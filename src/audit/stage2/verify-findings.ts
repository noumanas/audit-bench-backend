import { z } from 'zod';
import { Finding } from '../../common/types';
import { WithdrawnFinding } from '../../common/finding.schema';

/** Lines shown either side of each finding, so the checker sees the code the claim is about. */
const WINDOW = 20;

export const SEVERE = new Set<Finding['severity']>(['critical', 'high']);

export const verifyResultSchema = z.object({
  results: z
    .array(
      z.object({
        index: z.number().int(),
        verdict: z.enum(['confirmed', 'uncertain', 'rejected']),
        reason: z.string(),
      }),
    )
    .max(30),
});
export type VerifyResult = z.infer<typeof verifyResultSchema>;

export interface VerifyPromptOptions {
  filename: string;
  language?: string;
  code: string;
  /** The findings to check, numbered from 1 in the prompt. */
  findings: Finding[];
  /** Pull request reviews: the changed lines. A finding outside them is out of scope. */
  changedRanges?: Array<{ start: number; end: number }>;
  relatedContext?: string;
}

/**
 * A second, independent look at the review's most serious findings. The
 * checker sees each claim next to the code it cites and must either point to
 * what proves it, say it can't, or reject it with a concrete reason. It is
 * told it is checking another reviewer's work, so it has no stake in
 * agreeing.
 */
export function buildVerifyPrompt(opts: VerifyPromptOptions): string {
  const lines = opts.code.split('\n');
  const width = String(lines.length).length;
  const changed = opts.changedRanges;
  const inChange = (n: number) => !!changed?.some((r) => n >= r.start && n <= r.end);

  // One merged set of windows around every cited line, so shared code prints once.
  const windows: Array<{ from: number; to: number }> = [];
  const anchors = opts.findings
    .filter((f) => f.line != null)
    .map((f) => ({ start: f.line as number, end: Math.max(f.line as number, f.endLine ?? (f.line as number)) }))
    .sort((a, b) => a.start - b.start);
  for (const a of anchors) {
    const from = Math.max(1, a.start - WINDOW);
    const to = Math.min(lines.length, a.end + WINDOW);
    const last = windows[windows.length - 1];
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else windows.push({ from, to });
  }
  if (!windows.length) windows.push({ from: 1, to: Math.min(lines.length, 200) });

  const code = windows
    .map((w) => {
      const body = lines
        .slice(w.from - 1, w.to)
        .map((l, i) => `${changed ? (inChange(w.from + i) ? '>' : ' ') + ' ' : ''}${String(w.from + i).padStart(width)} | ${l}`)
        .join('\n');
      return `--- Lines ${w.from}-${w.to} ---\n\`\`\`\n${body}\n\`\`\``;
    })
    .join('\n\n');

  const claims = opts.findings
    .map((f, i) => {
      const where = f.line == null ? 'no line given' : f.endLine && f.endLine > f.line ? `lines ${f.line}-${f.endLine}` : `line ${f.line}`;
      return [
        `${i + 1}. [${f.severity}] ${f.title} (${where})`,
        `   Claim: ${f.description}`,
        `   Root cause given: ${f.rootCause}`,
        f.evidence ? `   Evidence given: ${f.evidence}` : null,
        f.failureScenario ? `   Failure scenario given: ${f.failureScenario}` : null,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');

  return `You are checking another reviewer's findings before they are shown to a developer. A wrong serious finding costs the developer's trust, so your job is to test each claim against the code, not to agree with it.

File: ${opts.filename}${opts.language ? ` (${opts.language})` : ''}
${changed ? '\nThis is a pull request review. Lines marked ">" are the lines the pull request changed; unmarked lines are unchanged context.\n' : ''}
${code}
${opts.relatedContext ? `\n${opts.relatedContext}\n` : ''}
Findings to check:

${claims}

For each finding, answer these questions from the code shown:
- Is the construct really what the finding says? A method with the same name as a dangerous function (for example model.eval() in PyTorch, or an ORM's update() method) is not that function.
- Does the problem actually happen on the lines cited, through a path the code can take? A keyword or a name alone is not evidence.
- If an input is called unsafe or untrusted, can it actually reach the risky call without being checked or parameterized along the way?
- Does the claim depend on how callers behave ("if it's called before the write", "if null is passed")? Reject it only if the code shown rules it out for every caller: every call site is shown (the context says "all N call sites shown") and none does it, or the function itself makes it impossible. If only some callers are shown, or none, it is "uncertain", even when the ones shown are safe.
${changed ? '- Is the problem on, or directly caused by, the changed (">") lines? An issue that sits entirely in unchanged code is out of scope for this review.\n' : ''}- Is the severity justified by what could really go wrong?

Then give one verdict per finding:
- "confirmed": you can point to the exact lines that show the problem is real, and it is in scope.
- "uncertain": it may be real, but proving it needs code you were not shown (for example a caller, a validator or a configuration).
- "rejected": the code shows the claim is wrong, or the issue is out of scope. Say exactly what in the code contradicts it.

"reason" is one or two sentences naming the lines or code that decided it.

Return ONLY a JSON object, no markdown fences, with this exact shape:
{"results": [{"index": <the finding's number>, "verdict": "confirmed" | "uncertain" | "rejected", "reason": "..."}]}`;
}

export interface VerificationReport {
  confirmed: number;
  uncertain: number;
  rejected: WithdrawnFinding[];
}

/**
 * Applies the checker's verdicts to the findings it was shown (`checked`,
 * whose positions match the prompt's numbering). Rejected findings are
 * dropped; uncertain ones become medium with capped confidence, so they no
 * longer block a merge on their own; confirmed ones are marked as such. A
 * finding the checker didn't answer for is left as it was.
 */
export function applyVerification(
  all: Finding[],
  checked: Finding[],
  results: VerifyResult['results'],
): { findings: Finding[]; report: VerificationReport } {
  const verdicts = new Map<Finding, VerifyResult['results'][number]>();
  for (const r of results) {
    const f = checked[r.index - 1];
    if (f && !verdicts.has(f)) verdicts.set(f, r);
  }
  const report: VerificationReport = { confirmed: 0, uncertain: 0, rejected: [] };
  const findings: Finding[] = [];
  for (const f of all) {
    const v = verdicts.get(f);
    if (!v) {
      findings.push(f);
    } else if (v.verdict === 'rejected') {
      report.rejected.push({ title: f.title, severity: f.severity, category: f.category, line: f.line, reason: v.reason });
    } else if (v.verdict === 'uncertain') {
      report.uncertain++;
      findings.push({ ...f, severity: 'medium', confidence: Math.min(f.confidence, 0.6), verification: 'uncertain' });
    } else {
      report.confirmed++;
      findings.push({ ...f, verification: 'confirmed' });
    }
  }
  return { findings, report };
}
