import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { findingFingerprint } from '../common/finding-fingerprint';
import { SignalCounts, reviewQuality } from './review-quality';
import {
  DEFAULT_THRESHOLDS,
  REVIEW_TOOLS,
  ReviewThresholds,
  ReviewTool,
  isDefaultThresholds,
} from '../common/review-thresholds';
import { FINDING_STILL_VALID, FeedbackContext, FeedbackReason, MAX_FEEDBACK_COMMENT } from '../common/feedback-reason';

export const RULE_KINDS = ['instruction', 'ignore_path', 'suppress'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

const NEGATIVE = ['down', 'not_an_issue', 'wont_fix'];
// 'dismissed' outcomes aren't counted: the 👎 behind them already is.
const POSITIVE = ['up', 'resolved', 'accepted'];
/** Dismissals of one kind of finding, in one repo, before it becomes a learned rule. */
export const LEARN_THRESHOLD = 2;
const MAX_PROMPT_RULES = 30;

export type FeedbackSignal =
  | 'up'
  | 'down'
  | 'not_an_issue'
  | 'resolved'
  | 'wont_fix'
  // What happened to a finding by the time its PR closed (see WebhooksService.harvestReactions).
  | 'accepted'
  | 'dismissed'
  | 'ignored'
  // A recheck after the contributor replied kept the finding, or kept it at a
  // lower severity. Recorded for review-quality metrics only: it's the
  // reviewer's judgment, not the team's, so it never trains a rule.
  | 'confirmed'
  | 'downgraded'
  // A person saw the finding (👀, or replied in its thread). Metrics only.
  | 'acknowledged';

export interface Owner {
  id: string;
  organizationId: string | null;
}

/** What a review needs from the rules in scope. */
export interface ReviewRules {
  instructions: string[];
  ignorePaths: string[];
  suppress: Array<{ fingerprint: string; text: string }>;
  /** The team's review strictness (ReviewSettings), or the defaults. */
  thresholds: ReviewThresholds;
  /** Stable hash of everything above: part of the AI cache key, so editing rules re-reviews instead of reusing. */
  key: string;
}

export const NO_RULES: ReviewRules = {
  instructions: [],
  ignorePaths: [],
  suppress: [],
  thresholds: DEFAULT_THRESHOLDS,
  key: '',
};

/** "owner/repo" from a scan's source name ("owner/repo#12", "group/project !3", "owner/repo"); null for a zip upload. */
export function repoFromSourceName(sourceName: string, sourceType: string): string | null {
  if (sourceType === 'zip') return null;
  return sourceName.replace(/\s*[#!]\d+$/, '').trim() || null;
}

/** The rules as prompt text for the AI. Empty when there are none. */
export function rulesPromptText(rules: Omit<ReviewRules, 'thresholds'>): string {
  const parts: string[] = [];
  if (rules.instructions.length) {
    parts.push(
      `Team rules (follow them; they override the defaults above):\n${rules.instructions.map((r) => `- ${r}`).join('\n')}`,
    );
  }
  if (rules.suppress.length) {
    parts.push(
      `The team has said these kinds of comments aren't useful to them. Don't raise them:\n${rules.suppress.map((r) => `- ${r.text}`).join('\n')}`,
    );
  }
  return parts.join('\n\n');
}

/**
 * Team review rules, and learning from feedback. Rules belong to a user, or
 * to their whole team when shared; feedback (reactions, how threads ended,
 * "won't fix" in the app) turns a kind of finding the team keeps dismissing
 * into a learned suppress rule they can see and switch off.
 */
@Injectable()
export class ReviewRulesService {
  private readonly logger = new Logger(ReviewRulesService.name);

  constructor(private readonly prisma: PrismaService) {}

  private scope(owner: Owner): Prisma.ReviewRuleWhereInput {
    return owner.organizationId
      ? { OR: [{ organizationId: owner.organizationId }, { userId: owner.id, organizationId: null }] }
      : { userId: owner.id, organizationId: null };
  }

  async list(owner: Owner) {
    return this.prisma.reviewRule.findMany({
      where: this.scope(owner),
      orderBy: [{ source: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async create(owner: Owner, input: { kind: RuleKind; text: string; repo?: string | null; shared?: boolean }) {
    const text = input.text.trim();
    if (!text) throw new BadRequestException('Write the rule first.');
    if (input.shared && !owner.organizationId)
      throw new BadRequestException('Join or create a team to share rules with it.');
    if (input.shared) await this.assertCanManageTeamRules(owner);
    return this.prisma.reviewRule.create({
      data: {
        userId: owner.id,
        organizationId: input.shared ? owner.organizationId : null,
        repo: input.repo?.trim() || null,
        kind: input.kind,
        text,
        // Hand-written rules steer the AI through the prompt; only learned
        // rules carry an exact fingerprint to filter findings by.
        fingerprint: null,
      },
    });
  }

  async update(owner: Owner, id: string, input: { enabled?: boolean; text?: string }) {
    const rule = await this.ownRule(owner, id);
    return this.prisma.reviewRule.update({
      where: { id: rule.id },
      data: {
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.text === undefined ? {} : { text: input.text.trim() }),
      },
    });
  }

  async remove(owner: Owner, id: string) {
    const rule = await this.ownRule(owner, id);
    await this.prisma.reviewRule.delete({ where: { id: rule.id } });
    return { deleted: true };
  }

  private async ownRule(owner: Owner, id: string) {
    const rule = await this.prisma.reviewRule.findFirst({ where: { id, ...this.scope(owner) } });
    if (!rule) throw new NotFoundException('Rule not found');
    if (rule.organizationId) await this.assertCanManageTeamRules(owner);
    return rule;
  }

  private async assertCanManageTeamRules(owner: Owner) {
    const user = await this.prisma.user.findUnique({ where: { id: owner.id }, select: { orgRole: true } });
    if (user?.orgRole !== 'owner' && user?.orgRole !== 'admin') {
      throw new ForbiddenException("Only your team's owners and admins can change team-wide rules.");
    }
  }

  /** The enabled rules that apply to a review of `repo` (null: a zip upload, so only rules for every repo). */
  async rulesFor(owner: Owner, repo: string | null): Promise<ReviewRules> {
    const rows = await this.prisma.reviewRule.findMany({
      where: {
        AND: [
          this.scope(owner),
          { enabled: true },
          repo ? { OR: [{ repo: null }, { repo: { equals: repo, mode: 'insensitive' } }] } : { repo: null },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
    const rules: ReviewRules = {
      instructions: rows
        .filter((r) => r.kind === 'instruction')
        .map((r) => r.text)
        .slice(0, MAX_PROMPT_RULES),
      ignorePaths: rows.filter((r) => r.kind === 'ignore_path').map((r) => r.text),
      suppress: rows
        .filter((r) => r.kind === 'suppress')
        .map((r) => ({ fingerprint: r.fingerprint ?? '', text: r.text }))
        .slice(0, MAX_PROMPT_RULES),
      thresholds: await this.thresholds(owner),
      key: '',
    };
    const custom = !isDefaultThresholds(rules.thresholds);
    const hasAny = rules.instructions.length || rules.ignorePaths.length || rules.suppress.length || custom;
    // Default thresholds stay out of the hash, so teams that never change them keep their cache keys.
    const hashed = custom ? rules : { ...rules, thresholds: undefined };
    rules.key = hasAny ? createHash('sha256').update(JSON.stringify(hashed)).digest('hex').slice(0, 16) : '';
    return rules;
  }

  // ---------- review settings (strictness) ----------

  private settingsWhere(owner: Owner) {
    return owner.organizationId ? { organizationId: owner.organizationId } : { userId: owner.id };
  }

  /** The thresholds in force for this team or personal account. */
  async thresholds(owner: Owner): Promise<ReviewThresholds> {
    const row = await this.prisma.reviewSettings.findUnique({ where: this.settingsWhere(owner) });
    if (!row) return DEFAULT_THRESHOLDS;
    return {
      minConfidence: row.minConfidence,
      severeMinConfidence: row.severeMinConfidence,
      deepNesting: row.deepNesting,
      veryHighComplexity: row.veryHighComplexity,
      optionalSuggestions: row.optionalSuggestions,
      disabledTools: row.disabledTools.filter((t): t is ReviewTool => (REVIEW_TOOLS as readonly string[]).includes(t)),
    };
  }

  /** Changes this team's (owners/admins only) or personal account's thresholds. Returns what's now in force. */
  async updateThresholds(owner: Owner, input: Partial<ReviewThresholds>): Promise<ReviewThresholds> {
    if (owner.organizationId) await this.assertCanManageTeamRules(owner);
    const next = { ...(await this.thresholds(owner)), ...input };
    if (next.severeMinConfidence < next.minConfidence) {
      throw new BadRequestException(
        'The confidence a critical or high finding needs must be at least the minimum confidence to publish.',
      );
    }
    const where = this.settingsWhere(owner);
    await this.prisma.reviewSettings.upsert({ where, create: { ...where, ...next }, update: next });
    return next;
  }

  /**
   * What happened to findings on closed pull requests over the last `days`:
   * accepted, dismissed or ignored, overall and by category. The measure of
   * whether reviews are useful.
   */
  async outcomes(owner: Owner, days = 90) {
    const rows = await this.prisma.findingFeedback.groupBy({
      by: ['category', 'signal'],
      where: {
        source: 'outcome',
        createdAt: { gte: new Date(Date.now() - days * 86_400_000) },
        ...(owner.organizationId
          ? { organizationId: owner.organizationId }
          : { userId: owner.id, organizationId: null }),
      },
      _count: { _all: true },
    });
    const blank = () => ({ accepted: 0, dismissed: 0, ignored: 0, total: 0 });
    const total = blank();
    const byCategory: Record<string, ReturnType<typeof blank>> = {};
    for (const r of rows) {
      const key = r.signal as 'accepted' | 'dismissed' | 'ignored';
      if (!(key in total)) continue;
      const cat = (byCategory[r.category] ??= blank());
      cat[key] += r._count._all;
      cat.total += r._count._all;
      total[key] += r._count._all;
      total.total += r._count._all;
    }
    return { days, total, byCategory };
  }

  /** Records one signal (idempotent per sourceRef) and updates the learned rule for that kind of finding. */
  async recordFeedback(
    owner: Owner,
    f: {
      repo: string;
      path: string;
      category: string;
      title: string;
      signal: FeedbackSignal;
      source: string;
      sourceRef: string;
      /** Why the developer disagreed, when they said. */
      reason?: FeedbackReason | null;
      comment?: string | null;
      context?: FeedbackContext | null;
    },
  ) {
    const { reason, comment, context, ...base } = f;
    const fingerprint = findingFingerprint(base);
    const details = {
      reason: reason ?? null,
      comment: comment?.trim().slice(0, MAX_FEEDBACK_COMMENT) || null,
      context: context ? (context as Prisma.InputJsonValue) : Prisma.DbNull,
    };
    try {
      await this.prisma.findingFeedback.upsert({
        where: { sourceRef: f.sourceRef },
        create: { ...base, ...details, fingerprint, userId: owner.id, organizationId: owner.organizationId },
        update: { signal: f.signal, ...details },
      });
      await this.learn(owner, f.repo, fingerprint, f.title, f.category);
    } catch (err) {
      this.logger.warn(`Couldn't record feedback ${f.sourceRef}: ${(err as Error).message}`);
    }
  }

  /** Withdraws a signal, e.g. a finding set back to "open" in the app. */
  async withdrawFeedback(owner: Owner, sourceRef: string) {
    const fb = await this.prisma.findingFeedback.findUnique({ where: { sourceRef } });
    if (!fb) return;
    await this.prisma.findingFeedback.delete({ where: { sourceRef } });
    await this.learn(owner, fb.repo, fb.fingerprint, fb.title, fb.category);
  }

  /**
   * Turns repeated dismissals into a learned rule: at LEARN_THRESHOLD
   * negative signals that outnumber the positive ones, for one kind of
   * finding in one repo. Keeps the evidence count current (a learned rule
   * the team switched off stays off), and removes the rule once the
   * evidence no longer supports it.
   */
  /**
   * Review-quality metrics over the last `days` (see reviewQuality): for one
   * team or user, or across everyone when `owner` is null (admin view).
   */
  async quality(owner: Owner | null, days = 90) {
    const since = new Date(Date.now() - days * 86_400_000);
    const feedbackScope = !owner
      ? {}
      : owner.organizationId
        ? { organizationId: owner.organizationId }
        : { userId: owner.id, organizationId: null };
    const rows = await this.prisma.findingFeedback.groupBy({
      by: ['source', 'signal'],
      where: { createdAt: { gte: since }, ...feedbackScope },
      _count: { _all: true },
    });
    const signals: SignalCounts = {};
    for (const r of rows) (signals[r.source] ??= {})[r.signal] = r._count._all;
    const reasonRows = await this.prisma.findingFeedback.groupBy({
      by: ['reason'],
      where: { createdAt: { gte: since }, reason: { not: null }, ...feedbackScope },
      _count: { _all: true },
    });
    // Why developers disagreed with findings: what to fix first.
    const reasons: Record<string, number> = {};
    for (const r of reasonRows) if (r.reason) reasons[r.reason] = r._count._all;

    const jobScope = !owner
      ? Prisma.empty
      : owner.organizationId
        ? Prisma.sql`AND j."organizationId" = ${owner.organizationId}`
        : Prisma.sql`AND j."userId" = ${owner.id} AND j."organizationId" IS NULL`;
    const [volume] = await this.prisma.$queryRaw<
      {
        reviews: bigint;
        findings: bigint | null;
        input: bigint | null;
        output: bigint | null;
        posted: bigint | null;
        open: bigint | null;
        dismissed: bigint | null;
      }[]
    >`
      SELECT COUNT(*) AS reviews,
             SUM((SELECT COALESCE(SUM(jsonb_array_length(f."findings")), 0) FROM "ScanFile" f WHERE f."scanJobId" = j."id")) AS findings,
             SUM(j."inputTokens") AS input, SUM(j."outputTokens") AS output,
             SUM((j."prRepeatStats"->>'posted')::int) AS posted,
             SUM((j."prRepeatStats"->>'open')::int) AS open,
             SUM((j."prRepeatStats"->>'dismissed')::int) AS dismissed
      FROM "ScanJob" j
      WHERE j."status" = 'completed' AND j."createdAt" >= ${since}
        AND j."sourceType" IN ('github_pr', 'gitlab_mr', 'bitbucket_pr') ${jobScope}`;

    return {
      days,
      reasons,
      ...reviewQuality(signals, {
        reviews: Number(volume?.reviews ?? 0),
        findings: Number(volume?.findings ?? 0),
        inputTokens: Number(volume?.input ?? 0),
        outputTokens: Number(volume?.output ?? 0),
        repeats: {
          posted: Number(volume?.posted ?? 0),
          open: Number(volume?.open ?? 0),
          dismissed: Number(volume?.dismissed ?? 0),
        },
      }),
    };
  }

  /**
   * This team's or account's findings that a developer disagreed with and
   * said why, newest first: the queue to review and turn into benchmark
   * cases or rule fixes. Scoped to the owner, so nobody sees another
   * team's code.
   */
  async disputed(owner: Owner, opts: { days?: number; reason?: string; limit?: number } = {}) {
    const days = opts.days ?? 90;
    return this.prisma.findingFeedback.findMany({
      where: {
        createdAt: { gte: new Date(Date.now() - days * 86_400_000) },
        reason: opts.reason ? opts.reason : { not: null },
        ...(owner.organizationId
          ? { organizationId: owner.organizationId }
          : { userId: owner.id, organizationId: null }),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(opts.limit ?? 100, 1), 500),
      select: {
        id: true,
        repo: true,
        path: true,
        category: true,
        title: true,
        signal: true,
        source: true,
        reason: true,
        comment: true,
        context: true,
        createdAt: true,
      },
    });
  }

  async learn(owner: Owner, repo: string, fingerprint: string, title: string, category: string) {
    const signals = await this.prisma.findingFeedback.groupBy({
      by: ['signal', 'reason'],
      where: {
        repo: { equals: repo, mode: 'insensitive' },
        fingerprint,
        ...(owner.organizationId
          ? { organizationId: owner.organizationId }
          : { userId: owner.id, organizationId: null }),
      },
      _count: { _all: true },
    });
    const count = (names: string[]) =>
      signals.filter((s) => names.includes(s.signal)).reduce((n, s) => n + s._count._all, 0);
    // "Wrong severity" or "bad fix" says the finding is real: never a reason to stop raising it.
    const negative = signals
      .filter((s) => NEGATIVE.includes(s.signal) && !FINDING_STILL_VALID.has(s.reason ?? ''))
      .reduce((n, s) => n + s._count._all, 0);
    const positive = count(POSITIVE);

    const existing = await this.prisma.reviewRule.findFirst({
      where: {
        kind: 'suppress',
        source: 'learned',
        fingerprint,
        repo: { equals: repo, mode: 'insensitive' },
        ...this.scope(owner),
      },
    });
    const learned = negative >= LEARN_THRESHOLD && negative > positive;
    if (existing) {
      // Evidence withdrawn (a finding reopened, a 👍 outweighing the 👎s): forget it; it's relearned if dismissed again.
      if (learned) await this.prisma.reviewRule.update({ where: { id: existing.id }, data: { evidence: negative } });
      else await this.prisma.reviewRule.delete({ where: { id: existing.id } });
      return;
    }
    if (learned) {
      await this.prisma.reviewRule.create({
        data: {
          userId: owner.id,
          organizationId: owner.organizationId,
          repo,
          kind: 'suppress',
          source: 'learned',
          fingerprint,
          evidence: negative,
          text: `${title} (${category})`,
        },
      });
      this.logger.log(`Learned to skip "${title}" in ${repo}`);
    }
  }
}

/** Where a team can commit its own review conventions, first match wins. */
const RULES_FILE_PATHS = ['auditbench.md', '.auditbench.md', '.github/auditbench.md'];
const MAX_RULES_FILE_CHARS = 4000;

/** The repository's auditbench.md, if it has one, trimmed for the prompt. */
export function repoRulesFile(files: Array<{ path: string; content: string }>): string | null {
  for (const p of RULES_FILE_PATHS) {
    const f = files.find((x) => x.path.toLowerCase() === p);
    if (f?.content.trim()) return f.content.trim().slice(0, MAX_RULES_FILE_CHARS);
  }
  return null;
}

/** Adds a repository's auditbench.md to the rules, as conventions the AI follows. */
export function withRulesFile(rules: ReviewRules, file: string | null): ReviewRules {
  if (!file) return rules;
  const merged = { ...rules, instructions: [...rules.instructions, `From the repository's auditbench.md:\n${file}`] };
  merged.key = createHash('sha256')
    .update(JSON.stringify({ ...merged, key: '' }))
    .digest('hex')
    .slice(0, 16);
  return merged;
}
