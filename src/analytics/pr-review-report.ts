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

/** A running mean: a sum and a count, not the values themselves. */
class Mean {
  private sum = 0;
  private n = 0;
  add(x: number | null) {
    if (x === null) return;
    this.sum += x;
    this.n++;
  }
  value(): number | null {
    return this.n ? Math.round(this.sum / this.n) : null;
  }
}

class Period {
  readonly prs = new Set<string>();
  reviews = 0;
  bugs = 0;
  readonly time = new Mean();
  add(s: PrReportScan, bugs: number) {
    this.prs.add(prKey(s));
    this.reviews++;
    this.bugs += bugs;
    this.time.add(seconds(s));
  }
  totals(): PeriodTotals {
    return { pullRequests: this.prs.size, reviews: this.reviews, avgReviewSeconds: this.time.value(), bugsCaught: this.bugs };
  }
}

const top5 = (entries: Array<[string, number | null]>, desc = true) =>
  entries
    .filter((e): e is [string, number] => e[1] !== null && e[1] > 0)
    .map(([repo, value]) => ({ repo, value }))
    .sort((a, b) => (desc ? b.value - a.value : a.value - b.value))
    .slice(0, 5);

/**
 * Builds the pull request report one batch at a time from running totals
 * (counts, sums and the set of distinct pull request keys), so memory stays
 * small however many reviews the window holds. See AnalyticsService.prReviews.
 */
export class PrReviewAccumulator {
  private readonly start: Date;
  private readonly prevStart: Date;
  private readonly days: string[] = [];
  private readonly current = new Period();
  private readonly previous = new Period();
  private readonly byDay = new Map<string, { period: Period; sev: Record<Sev, number> }>();
  private readonly repoReviews = new Map<string, number>();
  private readonly repoBugs = new Map<string, number>();
  private readonly repoTime = new Map<string, Mean>();
  private readonly verdicts = { pass: 0, needs_work: 0, do_not_ship: 0 };
  private readonly outcomes = { accepted: 0, dismissed: 0, ignored: 0 };
  private readonly outcomeDays = new Map<string, { accepted: number; total: number }>();
  private readonly ratings = { up: 0, down: 0 };
  private readonly ratingDays = new Map<string, { up: number; down: number }>();

  constructor(private readonly opts: { windowDays: number; now?: Date }) {
    this.start = windowStart(opts.now ?? new Date(), opts.windowDays);
    this.prevStart = new Date(this.start.getTime() - opts.windowDays * 86_400_000);
    for (let i = 0; i < opts.windowDays; i++) {
      const d = day(new Date(this.start.getTime() + i * 86_400_000));
      this.days.push(d);
      this.byDay.set(d, { period: new Period(), sev: { critical: 0, high: 0, medium: 0, low: 0 } });
      this.outcomeDays.set(d, { accepted: 0, total: 0 });
      this.ratingDays.set(d, { up: 0, down: 0 });
    }
  }

  addScans(scans: PrReportScan[]): void {
    for (const s of scans) {
      const found = findingsOf(s);
      if (s.createdAt >= this.start) {
        this.current.add(s, found.length);
        const bucket = this.byDay.get(day(s.createdAt));
        if (bucket) {
          bucket.period.add(s, found.length);
          for (const f of found) bucket.sev[f.severity as Sev]++;
        }
        const repo = repoIdentity(s.sourceName, s.pullRequestUrl);
        this.repoReviews.set(repo, (this.repoReviews.get(repo) ?? 0) + 1);
        this.repoBugs.set(repo, (this.repoBugs.get(repo) ?? 0) + found.length);
        const mean = this.repoTime.get(repo) ?? new Mean();
        mean.add(seconds(s));
        this.repoTime.set(repo, mean);
        if (s.verdict && s.verdict in this.verdicts) this.verdicts[s.verdict as keyof typeof this.verdicts]++;
      } else if (s.createdAt >= this.prevStart) {
        this.previous.add(s, found.length);
      }
    }
  }

  addFeedback(rows: PrReportFeedback[]): void {
    for (const f of rows) {
      if (f.createdAt < this.start) continue;
      const d = day(f.createdAt);
      if (f.source === 'outcome' && (f.signal === 'accepted' || f.signal === 'dismissed' || f.signal === 'ignored')) {
        this.outcomes[f.signal]++;
        const o = this.outcomeDays.get(d);
        if (o) {
          o.total++;
          if (f.signal === 'accepted') o.accepted++;
        }
      } else if (f.source === 'reaction' && (f.signal === 'up' || f.signal === 'down')) {
        this.ratings[f.signal]++;
        const r = this.ratingDays.get(d);
        if (r) r[f.signal]++;
      }
    }
  }

  result(): PrReviewReport {
    const { accepted, dismissed, ignored } = this.outcomes;
    const closed = accepted + dismissed + ignored;
    return {
      windowDays: this.opts.windowDays,
      current: this.current.totals(),
      previous: this.previous.totals(),
      byDay: this.days.map((date) => {
        const b = this.byDay.get(date)!;
        const t = b.period.totals();
        return { date, reviews: t.reviews, pullRequests: t.pullRequests, bugs: t.bugsCaught, avgReviewSeconds: t.avgReviewSeconds, ...b.sev };
      }),
      topRepos: {
        byReviews: top5([...this.repoReviews.entries()]),
        byBugs: top5([...this.repoBugs.entries()]),
        // Slowest first: where review time is worth looking into.
        byReviewTime: top5([...this.repoTime.entries()].map(([repo, m]) => [repo, m.value()])),
      },
      verdicts: { ...this.verdicts },
      addressed: {
        accepted,
        dismissed,
        ignored,
        rate: closed ? Math.round((accepted / closed) * 1000) / 1000 : null,
        byDay: this.days.map((date) => ({ date, ...this.outcomeDays.get(date)! })),
      },
      ratings: { ...this.ratings, byDay: this.days.map((date) => ({ date, ...this.ratingDays.get(date)! })) },
    };
  }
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
  const acc = new PrReviewAccumulator(opts);
  acc.addScans(scans);
  acc.addFeedback(feedback);
  return acc.result();
}
