import { LineRange } from '../common/diff-ranges';
import { ANALYZABLE_EXTENSIONS } from '../common/language';
import { PrFeedbackFinding } from './pr-feedback.types';

const SEVERITY: Record<string, string> = {
  critical: '🔴 Critical',
  high: '🟠 High',
  medium: '🟡 Medium',
  low: '🔵 Low',
  info: '💡 Suggestion',
};

const CATEGORY: Record<string, string> = {
  Security: '🛡️ Security',
  Logic: '🧠 Logic',
  Performance: '⚡ Performance',
  Architecture: '🏗️ Architecture',
  Maintainability: '🧹 Maintainability',
  Testing: '🧪 Testing',
  'Semantic Accuracy': '🗣️ Semantic accuracy',
  Reliability: '🛟 Reliability',
  'Data Integrity': '🗃️ Data integrity',
  'API Design': '🔌 API design',
  Concurrency: '🔀 Concurrency',
  'Resource Management': '♻️ Resource management',
};

/**
 * Hidden markers. FINDING marks a thread Audit Bench Ai started, so a reply
 * in it is meant for the agent; REPLY marks the agent's own answers, so it
 * never answers itself — both are needed because comments post as the
 * user's own GitHub account, not a separate bot login.
 */
export const FINDING_MARKER = '<!-- audit-bench:finding -->';
const AUTOMATED_HEADER = '🤖 Audit Bench Ai (automated)';
export const REPLY_MARKER = '<!-- audit-bench:reply -->';

/** Longest range one comment covers; past this a finding points at its first line only. */
const MAX_RANGE_LINES = 40;

/**
 * Where an inline comment goes: its first and last line in the new file.
 * GitHub and GitLab only accept lines inside the diff, and a multi-line
 * comment must stay within one hunk, so the range is clipped to the hunk
 * holding the first line. Null when the finding has no line or it falls
 * outside every changed range.
 */
export function commentLines(f: PrFeedbackFinding, ranges?: LineRange[]): { start: number; end: number } | null {
  if (f.line === null || f.line < 1) return null;
  const hunk = ranges?.length ? ranges.find((r) => f.line! >= r.start && f.line! <= r.end) : undefined;
  if (ranges?.length && !hunk) return null;
  let end = f.endLine && f.endLine > f.line ? f.endLine : f.line;
  if (hunk) end = Math.min(end, hunk.end);
  if (end - f.line + 1 > MAX_RANGE_LINES) end = f.line;
  return { start: f.line, end };
}

/**
 * Drops the one-click replacement from findings whose lines overlap another
 * finding in the same file. Each suggestion replaces its lines wholesale, so
 * two of them over the same code conflict: accepting one would undo, or keep,
 * the other's problem. The text and example patch still explain the fix.
 */
export function withoutConflictingReplacements<
  T extends { path: string; line: number | null; endLine?: number | null; replacement?: string | null },
>(findings: T[]): T[] {
  const span = (f: T) => (f.line == null ? null : { start: f.line, end: f.endLine && f.endLine > f.line ? f.endLine : f.line });
  return findings.map((f, i) => {
    const a = span(f);
    if (f.replacement == null || !a) return f;
    const clash = findings.some((g, j) => {
      const b = span(g);
      return j !== i && g.path === f.path && b !== null && b.start <= a.end && a.start <= b.end;
    });
    return clash ? { ...f, replacement: null } : f;
  });
}

/** Review priority from severity: P0 must be fixed before merging, P3 is minor. Optional suggestions have none. */
export const PRIORITY: Record<string, { label: string; dot: string }> = {
  critical: { label: 'P0', dot: '🔴' },
  high: { label: 'P1', dot: '🟠' },
  medium: { label: 'P2', dot: '🟡' },
  low: { label: 'P3', dot: '🔵' },
};

/** Category icon alone, for the headline (the full label is in the hidden meta). */
export const categoryIcon = (category?: string | null) => (category ? (CATEGORY[category]?.split(' ')[0] ?? '') : '');

/**
 * Hidden data on each finding comment: what kind of finding it is, so a
 * reaction or a thread's outcome can be tied back to it (parseFindingComment)
 * without depending on the visible layout. "--" is escaped so a title can
 * never close the HTML comment early.
 */
const META_PREFIX = '<!-- audit-bench:meta ';
function metaLine(f: PrFeedbackFinding): string {
  const json = JSON.stringify({ category: f.category ?? 'Other', title: f.title, severity: f.severity }).replace(/--/g, '\\u002d\\u002d');
  return `${META_PREFIX}${json} -->`;
}

/** A prompt a developer can paste into an AI coding agent to fix this one finding. */
function agentPrompt(f: PrFeedbackFinding): string {
  const where =
    f.line != null ? (f.endLine && f.endLine > f.line ? ` around lines ${f.line}-${f.endLine}` : ` around line ${f.line}`) : '';
  return [
    `In ${f.path}${where}: ${f.title}.`,
    f.description,
    f.suggestedFix ? `Suggested fix: ${f.suggestedFix}` : null,
    f.verification === 'uncertain'
      ? 'This was NOT confirmed: first check the callers and the surrounding code to see whether the problem is real, and change nothing if it is not.'
      : 'Verify this against the current code first, and only change it if it still applies. Keep the change minimal.',
  ]
    .filter(Boolean)
    .join(' ')
    // The prompt sits in a code block: a triple backtick inside would end it early.
    .replace(/`{3,}/g, '`');
}

/**
 * One finding as a review comment: a priority badge, the category icon and
 * the issue as a headline; what's wrong; how it was verified (the evidence,
 * and whether a second check or a deterministic tool confirmed it); why it
 * happens and when it breaks; the fix (a one-click suggestion when it fits
 * the commented lines exactly); a prompt for an AI coding agent; and a
 * footer inviting a reply, which is answered in the thread (see WebhooksService).
 */
export function inlineCommentBody(
  f: PrFeedbackFinding,
  opts: {
    plain?: boolean;
    at?: { start: number; end: number } | null;
    /** Posted through a person's own account: say plainly it's an automated review, not theirs. */
    viaUserAccount?: boolean;
  } = {},
): string {
  const priority = PRIORITY[f.severity];
  const lines: string[] = [];
  if (opts.plain) {
    // Plain Markdown (Bitbucket) shows HTML as text: no hidden markers, so the
    // header stays visible and parseable (it starts with the automated-review label).
    const header = [
      AUTOMATED_HEADER,
      priority?.label,
      f.category ? (CATEGORY[f.category] ?? f.category) : null,
      SEVERITY[f.severity] ?? f.severity,
    ]
      .filter(Boolean)
      .join(' | ');
    lines.push(`**${header}**`, '', `**${f.title}**`);
  } else {
    lines.push(FINDING_MARKER, metaLine(f));
    if (opts.viaUserAccount) lines.push(`<sub>${AUTOMATED_HEADER}</sub>`, '');
    const badge = priority ? `${priority.dot} **${priority.label}**` : (SEVERITY[f.severity] ?? '');
    lines.push([badge, categoryIcon(f.category), `**${f.title}**`].filter(Boolean).join(' '));
  }
  lines.push('', f.description);

  if (f.repeat === 'reappeared') lines.push('', '> ♻️ This was marked fixed earlier on this pull request and is back.');
  if (f.repeat === 'still_present') lines.push('', '> 🔁 These lines changed since this was first raised, and the issue is still there.');
  if (f.verification === 'uncertain') {
    lines.push(
      '',
      "> ⚠️ **Needs review:** a second check couldn't confirm this from the code it could see, so it was lowered to medium. Check it before acting on it.",
    );
  }

  // How this was verified: the evidence, and what stands behind it.
  const verified = [
    f.evidence,
    f.verification === 'confirmed' ? 'A second, independent check confirmed it against the code.' : null,
    f.source === 'tool' ? 'Found by a deterministic code check, not AI.' : null,
  ].filter(Boolean);
  if (verified.length) lines.push('', `**How this was verified:** ${verified.join(' ')}`);
  if (f.rootCause) lines.push('', `**Why it happens:** ${f.rootCause}`);
  if (f.failureScenario) lines.push('', `**When it breaks:** ${f.failureScenario}`);
  if (f.testEvidence) lines.push('', `**Tests:** ${f.testEvidence}`);
  if (f.suggestedFix) lines.push('', `**Suggested fix:** ${f.suggestedFix}`);
  // A GitHub suggestion replaces exactly the commented lines, so it's only
  // offered when the comment covers precisely the lines the fix rewrites.
  // A finding the second check couldn't confirm gets no patch to apply: a one-click
  // fix for a problem that may not exist can introduce the bug it claims to fix.
  const unconfirmed = f.verification === 'uncertain';
  const suggestion =
    !opts.plain &&
    !unconfirmed &&
    f.replacement != null &&
    f.line != null &&
    opts.at?.start === f.line &&
    opts.at.end === (f.endLine && f.endLine > f.line ? f.endLine : f.line) &&
    f.replacement.split('\n').length <= 60 &&
    !f.replacement.includes('```');
  if (suggestion) {
    lines.push('', '**Suggested change** (commit it with one click):', '```suggestion', f.replacement!.replace(/\n$/, ''), '```');
  } else if (unconfirmed && (f.replacement != null || f.examplePatch?.trim())) {
    lines.push('', '_No code change is suggested until this is confirmed._');
  } else if (f.examplePatch?.trim()) {
    // A longer fence than any run of backticks inside the patch keeps it from closing early.
    const longest = Math.max(2, ...(f.examplePatch.match(/`+/g) ?? []).map((m) => m.length));
    const fence = '`'.repeat(longest + 1);
    // GitHub and GitLab both take a file extension as the highlighting language.
    const ext = f.path.split('.').pop()?.toLowerCase() ?? '';
    lines.push('', `${fence}${ANALYZABLE_EXTENSIONS.has(ext) ? ext : ''}`, f.examplePatch.trimEnd(), fence);
  }

  // The "fix it with your agent" step: this one finding, ready to paste.
  if (!opts.plain) {
    lines.push('', '<details>', '<summary>🤖 Prompt for AI agents</summary>', '', '```text', agentPrompt(f), '```', '', '</details>');
  }

  const meta = [
    // A tool's finding is deterministic: a confidence score would only be decoration.
    typeof f.confidence === 'number' && f.source !== 'tool' ? `${Math.round(f.confidence * 100)}% confidence` : null,
    // Replies and reactions are only acted on for GitHub so far.
    opts.plain ? 'Audit Bench Ai' : '💬 Reply here and Audit Bench Ai will recheck the code',
    opts.plain ? null : '👀 to acknowledge · 👍/👎 teaches it what your team wants',
  ].filter(Boolean);
  lines.push('', opts.plain ? `_${meta.join(' · ')}_` : `<sub>${meta.join(' · ')}</sub>`);
  return lines.join('\n');
}

/**
 * Reads the category and title back out of one of our inline comments
 * (see inlineCommentBody), to tie a reaction or a thread's outcome to the
 * kind of finding it was about. Null for any other comment.
 */
export function parseFindingComment(body: string): { category: string; title: string } | null {
  // Plain Markdown hosts (Bitbucket) get no hidden marker; their comments
  // always open with the automated-review header instead.
  const plainOurs = body.trimStart().startsWith(`**${AUTOMATED_HEADER} |`);
  if (!body.includes(FINDING_MARKER) && !plainOurs) return null;
  // Current comments carry the data hidden; older ones are read from the visible header below.
  const metaAt = body.indexOf(META_PREFIX);
  if (metaAt >= 0) {
    const end = body.indexOf(' -->', metaAt);
    try {
      const meta = JSON.parse(body.slice(metaAt + META_PREFIX.length, end)) as { category?: string; title?: string };
      if (meta.title) return { category: meta.category && meta.category in CATEGORY ? meta.category : 'Other', title: meta.title };
    } catch {
      // Unreadable: fall through to the visible header.
    }
  }
  const lines = body.split('\n').map((l) => l.trim());
  const headerAt = lines.findIndex(
    (l) => /^\*\*.*\|.*\*\*$/.test(l) || Object.keys(CATEGORY).some((c) => l.includes(c)),
  );
  const header = headerAt >= 0 ? lines[headerAt] : '';
  // Match the rendered label ("🗣️ Semantic accuracy") as well as the bare key.
  const category = Object.entries(CATEGORY).find(([key, label]) => header.includes(label) || header.includes(key))?.[0] ?? 'Other';
  const title = lines.slice(headerAt + 1).find((l) => /^\*\*.+\*\*$/.test(l) && !l.includes('|'));
  return title ? { category, title: title.slice(2, -2).trim() } : null;
}
