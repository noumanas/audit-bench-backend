import { ConfirmedFinding, ScanReport } from './attack-agent.types';
import { MappedFinding, describeLocation } from './mapper/finding-mapper';

/**
 * Renders a scan into what the customer sees: a PR comment and a GitHub Check.
 * It's a separate check from the static review ("Audit Bench Ai · Dynamic"), so
 * both can be required side by side. The comment leads with what this PR
 * introduced — the differentiator — and shows the proof, not just a warning.
 */

/** The dynamic scan's own check name. Branch protection matches it, so keep it stable. */
export const DYNAMIC_CHECK_NAME = 'Audit Bench Ai · Dynamic';

export type CheckConclusion = 'success' | 'neutral' | 'failure';

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const SEVERITY_ICON: Record<string, string> = {
  critical: '🔴',
  high: '🟠',
  medium: '🟡',
  low: '🔵',
  info: '💡',
};

/** PR-introduced first, then by severity — the order a reviewer should read them. */
function ordered(mapped: MappedFinding<ConfirmedFinding>[]): MappedFinding<ConfirmedFinding>[] {
  return [...mapped].sort((a, b) => {
    if (a.introducedByPr !== b.introducedByPr) return a.introducedByPr ? -1 : 1;
    return (SEVERITY_RANK[a.finding.severity] ?? 9) - (SEVERITY_RANK[b.finding.severity] ?? 9);
  });
}

/**
 * The merge gate. A confirmed critical blocks; other confirmed findings are
 * neutral (shown, but don't block a required check); a clean scan passes. A
 * scan that couldn't finish is neutral, never a block.
 */
export function scanCheckConclusion(report: ScanReport, mapped: MappedFinding<ConfirmedFinding>[]): CheckConclusion {
  if (report.stoppedBecause !== 'agent_finished' && mapped.length === 0) return 'neutral';
  if (mapped.some((m) => m.finding.severity === 'critical')) return 'failure';
  return mapped.length > 0 ? 'neutral' : 'success';
}

export interface ScanCheck {
  name: string;
  conclusion: CheckConclusion;
  headSha?: string;
  output: { title: string; summary: string };
}

export function scanCheck(
  report: ScanReport,
  mapped: MappedFinding<ConfirmedFinding>[],
  headSha?: string,
): ScanCheck {
  const conclusion = scanCheckConclusion(report, mapped);
  const prIntroduced = mapped.filter((m) => m.introducedByPr).length;
  const title =
    conclusion === 'failure'
      ? 'Confirmed exploit — fix before merging'
      : conclusion === 'neutral'
        ? mapped.length
          ? `${mapped.length} confirmed finding${mapped.length === 1 ? '' : 's'} worth a look`
          : 'Scan didn’t finish'
        : 'No exploitable issues found';
  const summary = [
    `Dynamic scan of ${report.target} (${report.provider}).`,
    `**Confirmed:** ${mapped.length}${prIntroduced ? ` · **introduced by this PR:** ${prIntroduced}` : ''}`,
    report.stoppedBecause !== 'agent_finished' ? `_Scan ${report.stoppedBecause.replace(/_/g, ' ')}._` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return { name: DYNAMIC_CHECK_NAME, conclusion, headSha, output: { title, summary } };
}

/** The unified PR comment: confirmed exploits, each mapped to the line that caused it. */
export function buildScanComment(report: ScanReport, mapped: MappedFinding<ConfirmedFinding>[]): string {
  const lines: string[] = ['## 🛡️ Audit Bench Ai — dynamic scan', ''];

  if (mapped.length === 0) {
    lines.push(
      report.stoppedBecause === 'agent_finished'
        ? `Attacked \`${report.target}\` and found **no exploitable issues** in scope. ✅`
        : `The scan of \`${report.target}\` **${report.stoppedBecause.replace(/_/g, ' ')}** before finishing; nothing confirmed so far.`,
    );
    lines.push('', footer(report));
    return lines.join('\n');
  }

  const prIntroduced = mapped.filter((m) => m.introducedByPr).length;
  lines.push(
    `Attacked \`${report.target}\` and confirmed **${mapped.length} issue${mapped.length === 1 ? '' : 's'}**` +
      (prIntroduced ? `, **${prIntroduced} introduced by this PR**.` : '.'),
    '',
  );

  for (const m of ordered(mapped)) {
    const f = m.finding;
    const icon = SEVERITY_ICON[f.severity] ?? '•';
    lines.push(`### ${icon} ${f.severity.toUpperCase()} — ${f.title}`);
    lines.push(`- **Where:** ${describeLocation(m)}`);
    if (f.url) lines.push(`- **Exploited:** \`${[f.method, f.url].filter(Boolean).join(' ')}\``);
    if (f.rationale) lines.push(`- **Why it's real:** ${f.rationale}`);
    lines.push('');
    lines.push('<details><summary>Evidence</summary>', '', '```', truncate(f.evidence, 1500), '```', '</details>', '');
  }

  lines.push(footer(report));
  return lines.join('\n');
}

function footer(report: ScanReport): string {
  return [
    '---',
    `Confirmed exploits only — ${report.candidateCount} raw candidate${report.candidateCount === 1 ? '' : 's'} triaged, ` +
      `${report.steps} step${report.steps === 1 ? '' : 's'}. Scan ran against a staging target you verified.`,
  ].join('\n');
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}
