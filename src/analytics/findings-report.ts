import type { Finding, FindingStatus, FindingStatuses } from '../common/finding.schema';

/** The scan fields the findings report reads (see AnalyticsService.findings). */
export interface ReportScan {
  id: string;
  sourceName: string;
  sourceType: string;
  pullRequestUrl: string | null;
  status: string;
  error: string | null;
  prPublishError: string | null;
  fileCount: number;
  filesScanned: number;
  createdAt: Date;
  files: Array<{ id: string; path: string; findings: unknown; findingStatuses: unknown }>;
}

export type ReportSeverity = 'critical' | 'high' | 'medium' | 'low';
const SEVERITIES: ReportSeverity[] = ['critical', 'high', 'medium', 'low'];
const PR_SOURCES = new Set(['github_pr', 'gitlab_mr', 'bitbucket_pr']);
/** Newest findings returned for the table; the counts and chart use all of them. */
export const MAX_REPORT_FINDINGS = 500;

export interface ReportFinding {
  scanId: string;
  scanFileId: string;
  index: number;
  title: string;
  severity: ReportSeverity;
  category: string;
  path: string;
  line: number | null;
  sourceName: string;
  sourceType: string;
  /** The repository, the same for manual and automatic reviews (see repoIdentity). */
  repo: string;
  pullRequest: boolean;
  pullRequestUrl: string | null;
  createdAt: string;
  status: FindingStatus;
  verification?: 'confirmed' | 'uncertain';
  source?: 'ai' | 'tool';
}

export interface FindingsReport {
  /** True when the range held more rows than one report reads (see AnalyticsService.readAll): the numbers are partial. */
  truncated?: boolean;
  windowDays: number;
  scope: 'security' | 'all';
  /** Open findings (not marked won't fix) by severity, and how many reviews they're spread over. */
  open: Record<ReportSeverity, { findings: number; reviews: number }>;
  /** New findings per day, by severity, oldest first, one entry per day in the window. */
  byDay: Array<{ date: string } & Record<ReportSeverity, number>>;
  /** Repositories with the most open findings. */
  topRepos: Array<{ repo: string; open: number }>;
  /** Share of findings with each outcome, for "addressed rate". */
  statusCounts: Record<FindingStatus, number>;
  findings: ReportFinding[];
  totalFindings: number;
  /** Reviews that didn't finish or weren't posted, so their findings may be incomplete. */
  incomplete: Array<{ id: string; sourceName: string; pullRequestUrl: string | null; reason: string; createdAt: string }>;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Where a window of `days` starts: midnight UTC on its first day. The query,
 * the totals and the daily chart all use this, so nothing is counted that
 * the chart doesn't show (and the first day is a whole day).
 */
export function windowStart(now: Date, days: number): Date {
  const first = new Date(now.getTime() - (days - 1) * 86_400_000);
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate()));
}

/** "acme/api #12" → "acme/api": the repository a scan's source name belongs to. */
export function repoOf(sourceName: string): string {
  return sourceName.replace(/\s*[#!]\d+$/, '').trim() || sourceName;
}

/**
 * The repository a review belongs to, the same however it was started: from
 * the pull request's URL when there is one (GitLab names a project
 * "group/project" in manual reviews but "project 42" in automatic ones), and
 * from the source name otherwise.
 */
export function repoIdentity(sourceName: string, pullRequestUrl?: string | null): string {
  if (pullRequestUrl) {
    try {
      const path = new URL(pullRequestUrl).pathname.replace(/^\/+/, '');
      if (path.includes('/-/')) return path.split('/-/')[0]; // GitLab: group/project/-/merge_requests/7
      const m = /^(.+?)\/(?:pull|pull-requests)\/\d+/.exec(path); // GitHub, Bitbucket
      if (m) return m[1];
    } catch {
      // Not a URL: fall back to the name.
    }
  }
  return repoOf(sourceName);
}

function incompleteReason(s: ReportScan): string | null {
  if (s.status === 'failed') return s.error ? `The review failed: ${s.error}` : 'The review failed.';
  if (s.status !== 'completed') return null;
  if (s.fileCount > 0 && s.filesScanned < s.fileCount) {
    return `Only ${s.filesScanned} of ${s.fileCount} files were reviewed.`;
  }
  if (PR_SOURCES.has(s.sourceType) && s.prPublishError) return `Reviewed, but not posted to the pull request: ${s.prPublishError}`;
  return null;
}

const MAX_INCOMPLETE = 20;
const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);

/**
 * Builds a findings report one batch of scans at a time, keeping only
 * running totals, the newest findings it will show, and the newest
 * incomplete reviews: memory stays the same however many scans the window
 * holds (see AnalyticsService.findings, which reads them in batches).
 */
export class FindingsAccumulator {
  private readonly start: Date;
  private readonly byDay: Map<string, { date: string } & Record<ReportSeverity, number>>;
  private readonly open = Object.fromEntries(SEVERITIES.map((s) => [s, { findings: 0, reviews: new Set<string>() }])) as Record<
    ReportSeverity,
    { findings: number; reviews: Set<string> }
  >;
  private readonly repoOpen = new Map<string, number>();
  private readonly statusCounts: Record<FindingStatus, number> = { open: 0, in_progress: 0, wont_fix: 0 };
  private findings: ReportFinding[] = [];
  private incomplete: FindingsReport['incomplete'] = [];
  private totalFindings = 0;

  constructor(private readonly opts: { windowDays: number; scope: 'security' | 'all'; now?: Date }) {
    this.start = windowStart(opts.now ?? new Date(), opts.windowDays);
    const days: string[] = [];
    for (let i = 0; i < opts.windowDays; i++) days.push(day(new Date(this.start.getTime() + i * 86_400_000)));
    this.byDay = new Map(days.map((d) => [d, { date: d, critical: 0, high: 0, medium: 0, low: 0 }]));
  }

  add(scans: ReportScan[]): void {
    for (const scan of scans) {
      if (scan.createdAt < this.start) continue;
      const reason = incompleteReason(scan);
      if (reason) {
        this.incomplete.push({
          id: scan.id,
          sourceName: scan.sourceName,
          pullRequestUrl: scan.pullRequestUrl,
          reason,
          createdAt: scan.createdAt.toISOString(),
        });
      }
      const repo = repoIdentity(scan.sourceName, scan.pullRequestUrl);
      for (const file of scan.files) {
        const list = (Array.isArray(file.findings) ? file.findings : []) as Finding[];
        const statuses = (file.findingStatuses ?? {}) as FindingStatuses;
        list.forEach((f, index) => {
          if (!f || !SEVERITIES.includes(f.severity as ReportSeverity)) return;
          if (this.opts.scope === 'security' && f.category !== 'Security') return;
          const severity = f.severity as ReportSeverity;
          const status: FindingStatus = statuses[index] ?? 'open';
          this.totalFindings++;
          this.statusCounts[status]++;
          const bucket = this.byDay.get(day(scan.createdAt));
          if (bucket) bucket[severity]++;
          if (status !== 'wont_fix') {
            this.open[severity].findings++;
            this.open[severity].reviews.add(scan.id);
            this.repoOpen.set(repo, (this.repoOpen.get(repo) ?? 0) + 1);
          }
          this.findings.push({
            scanId: scan.id,
            scanFileId: file.id,
            index,
            title: f.title,
            severity,
            category: f.category,
            path: file.path,
            line: f.line ?? null,
            sourceName: scan.sourceName,
            sourceType: scan.sourceType,
            repo,
            pullRequest: PR_SOURCES.has(scan.sourceType),
            pullRequestUrl: scan.pullRequestUrl,
            createdAt: scan.createdAt.toISOString(),
            status,
            ...(f.verification ? { verification: f.verification } : {}),
            ...(f.source ? { source: f.source } : {}),
          });
        });
      }
    }
    // Keep only what can be shown: the newest findings and incomplete reviews.
    if (this.findings.length > 2 * MAX_REPORT_FINDINGS) this.findings = this.sortedFindings().slice(0, MAX_REPORT_FINDINGS);
    if (this.incomplete.length > 2 * MAX_INCOMPLETE) this.incomplete = this.incomplete.sort(newestFirst).slice(0, MAX_INCOMPLETE);
  }

  private sortedFindings(): ReportFinding[] {
    return this.findings.sort((a, b) => newestFirst(a, b) || SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  }

  result(): FindingsReport {
    return {
      windowDays: this.opts.windowDays,
      scope: this.opts.scope,
      open: Object.fromEntries(
        SEVERITIES.map((s) => [s, { findings: this.open[s].findings, reviews: this.open[s].reviews.size }]),
      ) as FindingsReport['open'],
      byDay: [...this.byDay.values()],
      topRepos: [...this.repoOpen.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([repo, n]) => ({ repo, open: n })),
      statusCounts: this.statusCounts,
      findings: this.sortedFindings().slice(0, MAX_REPORT_FINDINGS),
      totalFindings: this.totalFindings,
      incomplete: this.incomplete.sort(newestFirst).slice(0, MAX_INCOMPLETE),
    };
  }
}

/**
 * Findings across a workspace's scans and pull request reviews: what's
 * open by severity, what arrived each day, and the newest findings with
 * where they are. "security" keeps only Security findings; "all" is every
 * finding (the "bugs caught" view). Optional ("info") suggestions are left out.
 */
export function buildFindingsReport(
  scans: ReportScan[],
  opts: { windowDays: number; scope: 'security' | 'all'; now?: Date },
): FindingsReport {
  const acc = new FindingsAccumulator(opts);
  acc.add(scans);
  return acc.result();
}
