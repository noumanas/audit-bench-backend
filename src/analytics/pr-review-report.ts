import type { Finding } from '../common/finding.schema';
import { repoIdentity, windowStart } from './findings-report';

/** The scan fields the pull request report reads (PR and MR reviews only). */
export interface PrReportScan {
  sourceType: string;
  /** The PR's page on the host: its identity, since display names differ between manual and automatic reviews. */
  pullRequestUrl: string | null;
  sourceName: string;
  createdAt: Date;
  completedAt: Date | null;
  status: string;
  verdict: string | null;
  files: Array<{ findings: unknown }>;
}

/** The feedback fields it reads: outcomes when a PR closed, and 👍/👎 reactions. */
export interface PrReportFeedback {
  repo: string;
  signal: string;
  source: string;
  createdAt: Date;
}

export interface PeriodTotals {
  /** Distinct pull requests reviewed. */
  pullRequests: number;
  /** Review runs (a pull request is reviewed again on each push). */
  reviews: number;
  /** Mean seconds from a review starting to finishing, over completed reviews. */
  avgReviewSeconds: number | null;
  /** Findings raised (optional suggestions excluded). */
  bugsCaught: number;
}

type Sev = 'critical' | 'high' | 'medium' | 'low';
const SEVERITIES: Sev[] = ['critical', 'high', 'medium', 'low'];

export interface PrReviewReport {
  /** True when the range held more rows than one report reads (see AnalyticsService.readAll): the numbers are partial. */
  truncated?: boolean;
  windowDays: number;
  current: PeriodTotals;
  /** The same window immediately before, for the change figures. */
  previous: PeriodTotals;
  byDay: Array<{ date: string; reviews: number; pullRequests: number; bugs: number; avgReviewSeconds: number | null } & Record<Sev, number>>;
  topRepos: {
    byReviews: Array<{ repo: string; value: number }>;
    byBugs: Array<{ repo: string; value: number }>;
    byReviewTime: Array<{ repo: string; value: number }>;
  };
  verdicts: { pass: number; needs_work: number; do_not_ship: number };
  /** What happened to findings by the time their PR closed. */
  addressed: { accepted: number; dismissed: number; ignored: number; rate: number | null; byDay: Array<{ date: string; accepted: number; total: number }> };
  /** 👍 and 👎 on the bot's inline comments. */
  ratings: { up: number; down: number; byDay: Array<{ date: string; up: number; down: number }> };
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
/** One pull request, whichever way it was reviewed: the host plus its URL (the display name only as a fallback). */
const prKey = (s: PrReportScan) => `${s.sourceType}:${(s.pullRequestUrl || s.sourceName).trim().toLowerCase()}`;

function findingsOf(s: PrReportScan): Finding[] {
  return s.files.flatMap((f) => (Array.isArray(f.findings) ? (f.findings as Finding[]) : [])).filter((f) => f && SEVERITIES.includes(f.severity as Sev));
}

function seconds(s: PrReportScan): number | null {
  if (s.status !== 'completed' || !s.completedAt) return null;
  const secs = (s.completedAt.getTime() - s.createdAt.getTime()) / 1000;
  return secs >= 0 ? secs : null;
}

function totals(scans: PrReportScan[]): PeriodTotals {
  return {
    pullRequests: new Set(scans.map(prKey)).size,
    reviews: scans.length,
    avgReviewSeconds: mean(scans.map(seconds).filter((x): x is number => x !== null)),
    bugsCaught: scans.reduce((n, s) => n + findingsOf(s).length, 0),
  };
}

function top(map: Map<string, number[]>, reduce: (xs: number[]) => number, desc = true) {
  return [...map.entries()]
    .map(([repo, xs]) => ({ repo, value: reduce(xs) }))
    .filter((r) => r.value > 0)
    .sort((a, b) => (desc ? b.value - a.value : a.value - b.value))
    .slice(0, 5);
}

/**
 * Pull request review analytics for one window, with the previous window's
 * totals for comparison: volume, how long reviews take, findings by day and
 * severity, the busiest repositories, verdicts, how many findings teams
 * acted on, and how they rated the comments.
 */
export function buildPrReviewReport(
  scans: PrReportScan[],
  feedback: PrReportFeedback[],
  opts: { windowDays: number; now?: Date },
): PrReviewReport {
  const now = opts.now ?? new Date();
  const start = windowStart(now, opts.windowDays);
  const prevStart = new Date(start.getTime() - opts.windowDays * 86_400_000);
  const current = scans.filter((s) => s.createdAt >= start);
  const previous = scans.filter((s) => s.createdAt >= prevStart && s.createdAt < start);

  const days: string[] = [];
  for (let i = 0; i < opts.windowDays; i++) days.push(day(new Date(start.getTime() + i * 86_400_000)));
  const buckets = new Map(days.map((d) => [d, { scans: [] as PrReportScan[] }]));
  for (const s of current) buckets.get(day(s.createdAt))?.scans.push(s);

  const repoReviews = new Map<string, number[]>();
  const repoBugs = new Map<string, number[]>();
  const repoTime = new Map<string, number[]>();
  const verdicts = { pass: 0, needs_work: 0, do_not_ship: 0 };
  for (const s of current) {
    const repo = repoIdentity(s.sourceName, s.pullRequestUrl);
    (repoReviews.get(repo) ?? repoReviews.set(repo, []).get(repo)!).push(1);
    (repoBugs.get(repo) ?? repoBugs.set(repo, []).get(repo)!).push(findingsOf(s).length);
    const secs = seconds(s);
    if (secs !== null) (repoTime.get(repo) ?? repoTime.set(repo, []).get(repo)!).push(secs);
    if (s.verdict && s.verdict in verdicts) verdicts[s.verdict as keyof typeof verdicts]++;
  }

  const recent = feedback.filter((f) => f.createdAt >= start);
  const outcomes = recent.filter((f) => f.source === 'outcome');
  const reactions = recent.filter((f) => f.source === 'reaction' && (f.signal === 'up' || f.signal === 'down'));
  const count = (list: PrReportFeedback[], signal: string) => list.filter((f) => f.signal === signal).length;
  const accepted = count(outcomes, 'accepted');
  const dismissed = count(outcomes, 'dismissed');
  const ignored = count(outcomes, 'ignored');
  const closed = accepted + dismissed + ignored;

  return {
    windowDays: opts.windowDays,
    current: totals(current),
    previous: totals(previous),
    byDay: days.map((date) => {
      const list = buckets.get(date)!.scans;
      const found = list.flatMap(findingsOf);
      return {
        date,
        reviews: list.length,
        pullRequests: new Set(list.map(prKey)).size,
        bugs: found.length,
        avgReviewSeconds: mean(list.map(seconds).filter((x): x is number => x !== null)),
        ...(Object.fromEntries(SEVERITIES.map((sev) => [sev, found.filter((f) => f.severity === sev).length])) as Record<Sev, number>),
      };
    }),
    topRepos: {
      byReviews: top(repoReviews, (xs) => xs.length),
      byBugs: top(repoBugs, (xs) => xs.reduce((a, b) => a + b, 0)),
      // Slowest first: where review time is worth looking into.
      byReviewTime: top(repoTime, (xs) => mean(xs) ?? 0),
    },
    verdicts,
    addressed: {
      accepted,
      dismissed,
      ignored,
      rate: closed ? Math.round((accepted / closed) * 1000) / 1000 : null,
      byDay: days.map((date) => {
        const list = outcomes.filter((f) => day(f.createdAt) === date);
        return { date, accepted: count(list, 'accepted'), total: list.length };
      }),
    },
    ratings: {
      up: count(reactions, 'up'),
      down: count(reactions, 'down'),
      byDay: days.map((date) => {
        const list = reactions.filter((f) => day(f.createdAt) === date);
        return { date, up: count(list, 'up'), down: count(list, 'down') };
      }),
    },
  };
}
