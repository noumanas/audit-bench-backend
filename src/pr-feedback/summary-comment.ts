import { BRAND_MARK_DATA_URI, BRAND_PURPLE } from '../common/brand';
import { MergeReadiness } from '../common/merge-readiness';
import { PrFeedback, REVIEW_FOOTER, automatedReviewNotice } from './pr-feedback.types';
import { PreMergeCheck, safeMermaid } from './pr-insights';
import { PRIORITY, categoryIcon } from './inline-comment';

/** Hidden marker on the summary, so Audit Bench Ai can tell its own summaries apart. */
export const SUMMARY_MARKER = '<!-- audit-bench:summary -->';

// Brand header: white mark on a black label, "Open full report" on purple.
const OPEN_BADGE =
  `https://img.shields.io/badge/Audit%20Bench%20Ai-Open%20full%20report%20%E2%86%97-${BRAND_PURPLE}` +
  `?style=for-the-badge&labelColor=000000&logo=${encodeURIComponent(BRAND_MARK_DATA_URI)}`;

const VERDICT_LABEL = { pass: '✅ Pass', needs_work: '⚠️ Needs work', do_not_ship: '⛔ Do not ship' } as const;

const READINESS_LABEL: Record<MergeReadiness['status'], string> = {
  ready: '✅ Ready to merge',
  ready_with_notes: '🟡 Ready to merge, with notes',
  not_ready: '⛔ Not ready to merge',
  merged: '🟣 Already merged',
  closed: '⚪ Closed without merging',
};

const RISK_LABEL = { minimal: '⚪ Minimal', low: '🟢 Low', medium: '🟡 Medium', high: '🔴 High' } as const;
const CHECK_ICON: Record<PreMergeCheck['status'], string> = { pass: '✅', warning: '⚠️', fail: '❌' };

/** The files a check applies to, on their own lines inside its table cell. */
const fileCell = (files: string[] | undefined) =>
  files?.length ? files.map((f) => `<br>📄 \`${cell(f).replace(/`/g, '')}\``).join('') : '';

/** Table cells can't hold pipes or line breaks. */
const cell = (s: string | null | undefined) =>
  (s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ')
    .trim();

const details = (summary: string, body: string[], open = false) => [
  open ? '<details open>' : '<details>',
  `<summary>${summary}</summary>`,
  '',
  ...body,
  '',
  '</details>',
];

/**
 * The review's top-level comment, CodeRabbit-style: a button to the full
 * report, the count of inline comments, merge risk, a pre-merge checks
 * table (GitHub state, findings, and the AI's title / description / linked
 * issue / scope checks), a walkthrough, review details, a prompt an AI
 * coding agent can paste to fix everything, and how to talk back.
 */
/** "Not repeated: 2 still open from an earlier review, 1 your team dismissed." — or null. */
function notRepeatedNote(feedback: PrFeedback): string | null {
  const skipped = feedback.notRepeated;
  if (!skipped || skipped.open + skipped.dismissed === 0) return null;
  const parts = [
    skipped.open ? `${skipped.open} still open from an earlier review` : null,
    skipped.dismissed ? `${skipped.dismissed} your team dismissed` : null,
  ].filter(Boolean);
  return `_Not repeated: ${parts.join(', ')}._`;
}

/** Findings a second check withdrew before posting, one line each, with the reason. */
function withdrawnLines(feedback: PrFeedback): string[] {
  return (feedback.withdrawn ?? [])
    .slice(0, 15)
    .map((w) => `- \`${w.path}\`${w.line ? `:${w.line}` : ''}: **${w.title}**. ${w.reason}`);
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
/** Sort rank, most severe first; a severity outside the known four sorts last, never ahead of critical. */
const severityRank = (severity: string) => {
  const i = SEVERITY_ORDER.indexOf(severity);
  return i === -1 ? SEVERITY_ORDER.length : i;
};
const bySeverity = <T extends { severity: string }>(a: T, b: T) => severityRank(a.severity) - severityRank(b.severity);
const IMPACT_LABEL = { minimal: 'Minimal impact', low: 'Low impact', medium: 'Medium impact', high: 'High impact' } as const;

/**
 * How safe the pull request looks to merge, 1 to 5, and the advice that
 * goes with it. 5: nothing worth changing. 4: minor findings only. 3: at
 * least one high-priority finding. 2: a critical finding or a "do not ship"
 * verdict. 1: several critical findings.
 */
export function confidenceScore(feedback: PrFeedback): { score: number; advice: string } {
  const base = scoreFromFindings(feedback);
  // Known blockers outside the code (failing CI, merge conflicts) cap the score and lead the advice.
  const failed = (feedback.checks ?? []).find((c) => c.status === 'fail');
  const blocker =
    feedback.readiness?.status === 'not_ready'
      ? (feedback.readiness.blockers[0] ?? (failed ? `${failed.name}: ${failed.explanation}` : null))
      : failed
        ? `${failed.name}: ${failed.explanation}`
        : null;
  if (!blocker) return base;
  const reason = blocker.replace(/\.\s*$/, '');
  return base.score <= 2
    ? { score: base.score, advice: `${base.advice} Also not ready to merge: ${reason}.` }
    : { score: 2, advice: `Not ready to merge: ${reason}.` };
}

function scoreFromFindings(feedback: PrFeedback): { score: number; advice: string } {
  const count = (s: string) => feedback.findings.filter((f) => f.severity === s).length;
  const critical = count('critical');
  const high = count('high');
  const top = [...feedback.findings].sort(bySeverity)[0];
  if (critical >= 2) return { score: 1, advice: `Do not merge until the ${critical} critical findings are fixed, starting with "${top.title}".` };
  if (critical === 1 || feedback.verdict === 'do_not_ship') {
    return { score: 2, advice: top ? `Do not merge until "${top.title}" is fixed.` : 'Do not merge yet: see the checks below.' };
  }
  if (high) return { score: 3, advice: `Fix the ${high === 1 ? 'high-priority finding' : `${high} high-priority findings`} before merging.` };
  if (feedback.findings.length || feedback.verdict === 'needs_work') return { score: 4, advice: 'Safe to merge after a look at the findings below.' };
  return { score: 5, advice: 'Safe to merge: nothing worth changing was found.' };
}

/** One line per finding, highest priority first, with where it is. */
function findingLines(feedback: PrFeedback): string[] {
  return [...feedback.findings]
    .sort(bySeverity)
    .slice(0, 25)
    .map((f) => {
      const p = PRIORITY[f.severity];
      const where = f.line ? `${f.path}:${f.line}` : f.path;
      return `- ${p ? `${p.dot} **${p.label}** ` : ''}${categoryIcon(f.category)} ${f.title} · \`${where.replace(/`/g, '')}\``.replace(/\s{2,}/g, ' ');
    });
}

/** Optional suggestions, one line each: never comments, never the verdict. */
function suggestionLines(feedback: PrFeedback): string[] {
  return (feedback.suggestions ?? [])
    .slice(0, 20)
    .map((f) => `- \`${f.path}\`${f.line ? `:${f.line}` : ''}: **${f.title}**. ${f.suggestedFix || f.description}`);
}

export function buildSummaryBody(feedback: PrFeedback, opts: { posted?: number; headSha?: string } = {}): string {
  const sha = (opts.headSha ?? feedback.headSha)?.slice(0, 7);
  const insights = feedback.insights;
  const lines: string[] = [SUMMARY_MARKER];

  if (feedback.scanUrl) lines.push(`[![Open in Audit Bench Ai](${OPEN_BADGE})](${feedback.scanUrl})`, '');
  if (feedback.viaUserAccount) lines.push(automatedReviewNotice(feedback.viaUserAccount), '');
  if (feedback.requestedBy) lines.push(`_Review requested by @${feedback.requestedBy}._`, '');

  if (opts.posted === undefined) lines.push(`### Audit Bench Ai review: ${VERDICT_LABEL[feedback.verdict]}`);
  else if (opts.posted > 0) lines.push(`**Actionable comments posted: ${opts.posted}**`);
  else if (feedback.findings.length === 0) lines.push('No actionable comments were generated in this review. 🎉');
  else
    lines.push(
      `**Findings: ${feedback.findings.length}**, listed in the fix prompt below (they couldn't be placed as inline comments).`,
    );
  const repeats = notRepeatedNote(feedback);
  if (repeats) lines.push(repeats);
  lines.push('');

  // Confidence, impact and what to do, then the findings by priority.
  if (!feedback.local) {
    const { score, advice } = confidenceScore(feedback);
    lines.push(`**Confidence score: ${score}/5** ${'🟢'.repeat(score)}${'⚪'.repeat(5 - score)}`, '');
    if (insights) lines.push(`**[${IMPACT_LABEL[insights.mergeRisk.level]}]** ${insights.mergeRisk.explanation}`, '');
    lines.push(`**${advice}**`, '');
  }
  const found = findingLines(feedback);
  if (found.length) {
    lines.push(...details(`<b>Findings</b> (${feedback.findings.length})`, found, true), '');
  }

  const withdrawn = withdrawnLines(feedback);
  if (withdrawn.length) {
    lines.push(
      ...details(
        `<b>Withdrawn after a second check:</b> ${feedback.withdrawn!.length}`,
        [
          'A second, independent check tested these against the code and found them wrong, so they weren’t posted. If one is real, say so in a comment.',
          '',
          ...withdrawn,
        ],
        false,
      ),
      '',
    );
  }

  // Merge risk (AI) and readiness (GitHub state + findings).
  if (insights) {
    lines.push(
      ...details(
        `<b>Merge risk:</b> ${RISK_LABEL[insights.mergeRisk.level]}${sha ? ` · up to <code>${sha}</code>` : ''}`,
        [insights.mergeRisk.explanation],
        true,
      ),
      '',
    );
  }
  if (feedback.readiness) {
    lines.push(`**Merge readiness:** ${READINESS_LABEL[feedback.readiness.status]}`, '');
    // Without a checks table, list what's behind the verdict.
    if (!feedback.checks?.length) {
      if (feedback.readiness.blockers.length) {
        lines.push('_Fix before merging:_', ...feedback.readiness.blockers.map((b) => `- ${b}`), '');
      }
      if (feedback.readiness.notes.length) {
        lines.push('_Worth a look:_', ...feedback.readiness.notes.map((n) => `- ${n}`), '');
      }
    }
  }

  const checks: PreMergeCheck[] = [
    ...(feedback.checks ?? []),
    ...(insights?.checks ?? []).map((c) => ({ ...c, resolution: c.resolution ?? undefined })),
  ];
  if (checks.length) {
    const failed = checks.filter((c) => c.status !== 'pass');
    const passed = checks.filter((c) => c.status === 'pass');
    const errors = failed.filter((c) => c.status === 'fail').length;
    const warnings = failed.length - errors;
    const counts = [
      errors && `${errors} error${errors === 1 ? '' : 's'}`,
      warnings && `${warnings} warning${warnings === 1 ? '' : 's'}`,
    ].filter(Boolean);
    const body: string[] = [];
    if (failed.length) {
      body.push(
        errors ? `❌ **Failed checks: ${counts.join(', ')}**` : `⚠️ **Checks to review: ${counts.join(', ')}**`,
        '',
        '| Check name | Status | Explanation | Resolution |',
        '| --- | :---: | --- | --- |',
        ...failed.map(
          (c) =>
            `| ${cell(c.name)} | ${CHECK_ICON[c.status]} | ${cell(c.explanation)}${fileCell(c.files)} | ${cell(c.resolution) || '-'} |`,
        ),
        '',
      );
    }
    if (passed.length) {
      body.push(
        ...details(
          `✅ Passed checks: ${passed.length} passed`,
          [
            '| Check name | Status | Explanation |',
            '| --- | :---: | --- |',
            ...passed.map((c) => `| ${cell(c.name)} | ✅ | ${cell(c.explanation)} |`),
          ],
          !failed.length,
        ),
      );
    }
    const tally = [`✅ ${passed.length}`, warnings && `⚠️ ${warnings}`, errors && `❌ ${errors}`].filter(Boolean);
    lines.push(...details(`<b>Pre-merge checks:</b> ${tally.join(' · ')}`, body, true), '');
  }

  if (insights) {
    lines.push(
      ...details('📝 Walkthrough', [
        insights.walkthrough,
        ...(insights.files.length
          ? [
              '',
              '| File | Changes |',
              '| --- | --- |',
              ...insights.files.map((f) => `| \`${cell(f.path)}\` | ${cell(f.summary)} |`),
            ]
          : []),
      ]),
      '',
    );
    // GitHub and GitLab render Mermaid code blocks as diagrams. Re-checked here
    // too: a stored review from before the check must not post anything unsafe.
    const diagram = safeMermaid(insights.diagram);
    if (diagram) lines.push(...details('📊 Diagram', ['```mermaid', diagram, '```'], true), '');
  }

  const counts = ['critical', 'high', 'medium', 'low']
    .map((s) => [s, feedback.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n);
  lines.push(
    ...details('ℹ️ Review info', [
      ...(sha ? [`- **Commit:** \`${sha}\``] : []),
      `- **Verdict:** ${VERDICT_LABEL[feedback.verdict]}`,
      `- **Findings:** ${counts.length ? counts.map(([s, n]) => `${n} ${s}`).join(', ') : 'none'}`,
      `- **Review:** ${feedback.local ? 'automated local checks only (free review, no AI)' : 'local checks plus AI review of the changed lines'}`,
      ...(feedback.summary ? [`- **Scope:** ${feedback.summary}`] : []),
    ]),
    '',
  );

  const suggestions = suggestionLines(feedback);
  if (suggestions.length) {
    lines.push(...details(`💡 Optional suggestions (${feedback.suggestions!.length})`, suggestions), '');
  }

  if (feedback.findings.length) {
    lines.push(
      ...details('🤖 Prompt to fix review comments', [
        '````text',
        'Verify each finding against the current code and only fix it if it still applies.',
        '',
        ...feedback.findings
          .slice(0, 50)
          .flatMap((f) => [
            `In \`@${f.path}\`${f.line ? ` around ${f.endLine && f.endLine > f.line ? `lines ${f.line} - ${f.endLine}` : `line ${f.line}`}` : ''}: ${f.title}. ${f.description}${f.suggestedFix ? ` Suggested fix: ${f.suggestedFix}` : ''}`,
            '',
          ]),
        '````',
      ]),
      '',
    );
  }

  // Replies and mentions only reach Audit Bench Ai through the GitHub App (or a
  // repo webhook). A review posted through someone's account on another
  // team's repo can't hear them, so don't promise an answer that never comes.
  if (!feedback.viaUserAccount) {
    lines.push(
      '💬 Reply to any inline comment and Audit Bench Ai will recheck that code and answer in the thread. Mention `@auditbench` in the conversation to ask about the whole PR.',
      '',
    );
  }
  if (feedback.scanUrl) lines.push(`🛠️ [Open the full report and fix with AI](${feedback.scanUrl})`);
  lines.push(
    '',
    'Thanks for using [Audit Bench Ai](https://auditbenchai.com/?utm_source=pr_review&utm_medium=comment)! Free pull request reviews for open source: paste any public PR at [auditbenchai.com/scan](https://auditbenchai.com/scan?utm_source=pr_review&utm_medium=comment).',
    '',
    REVIEW_FOOTER,
  );
  return lines.join('\n');
}

/**
 * The summary for hosts whose Markdown shows HTML as text (Bitbucket): the
 * same content as buildSummaryBody, without collapsible sections or tables.
 */
export function buildPlainSummary(feedback: PrFeedback, opts: { posted?: number; headSha?: string } = {}): string {
  const sha = (opts.headSha ?? feedback.headSha)?.slice(0, 7);
  const counts = ['critical', 'high', 'medium', 'low']
    .map((s) => [s, feedback.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n);
  const lines = [`### Audit Bench Ai review: ${VERDICT_LABEL[feedback.verdict]}`, ''];
  if (feedback.viaUserAccount) lines.push(automatedReviewNotice(feedback.viaUserAccount).replace(/^> /, ''), '');
  if (opts.posted !== undefined) {
    lines.push(
      opts.posted > 0
        ? `**Actionable comments posted: ${opts.posted}**`
        : feedback.findings.length
          ? `**Findings: ${feedback.findings.length}**, listed below.`
          : 'No actionable comments were generated in this review. 🎉',
      '',
    );
  }
  const repeats = notRepeatedNote(feedback);
  if (repeats) lines.push(repeats, '');
  if (!feedback.local) {
    const { score, advice } = confidenceScore(feedback);
    lines.push(`**Confidence score: ${score}/5**. ${advice}`, '');
  }
  const found = findingLines(feedback);
  if (found.length) lines.push('**Findings by priority:**', ...found, '');
  const withdrawn = withdrawnLines(feedback);
  if (withdrawn.length) lines.push(`**Withdrawn after a second check** (found wrong, not posted):`, ...withdrawn, '');
  if (feedback.readiness) lines.push(`**Merge readiness:** ${READINESS_LABEL[feedback.readiness.status]}`, '');
  lines.push(`**Findings:** ${counts.length ? counts.map(([s, n]) => `${n} ${s}`).join(', ') : 'none'}`, '');
  if (feedback.summary) lines.push(`**Scope:** ${feedback.summary}${sha ? ` (commit \`${sha}\`)` : ''}`, '');
  if (feedback.findings.length) {
    lines.push(
      '**Prompt to fix review comments** (paste into your AI coding agent):',
      '',
      '```text',
      'Verify each finding against the current code and only fix it if it still applies.',
      '',
      ...feedback.findings
        .slice(0, 50)
        .flatMap((f) => [
          `In \`@${f.path}\`${f.line ? ` around ${f.endLine && f.endLine > f.line ? `lines ${f.line} - ${f.endLine}` : `line ${f.line}`}` : ''}: ${f.title}. ${f.description}${f.suggestedFix ? ` Suggested fix: ${f.suggestedFix}` : ''}`,
          '',
        ]),
      '```',
      '',
    );
  }
  const suggestions = suggestionLines(feedback);
  if (suggestions.length) lines.push('**Optional suggestions** (no action needed):', '', ...suggestions, '');
  if (feedback.scanUrl) lines.push(`[Open the full report and fix with AI](${feedback.scanUrl})`, '');
  lines.push(
    '_Reviewed by [Audit Bench Ai](https://auditbenchai.com/?utm_source=pr_review&utm_medium=comment). Free pull request reviews for open source at [auditbenchai.com/scan](https://auditbenchai.com/scan?utm_source=pr_review&utm_medium=comment)._',
  );
  return lines.join('\n');
}
