/**
 * The four DORA delivery metrics for one repository, from GitHub data:
 * deployment frequency, lead time for changes, change failure rate and time
 * to restore service.
 *
 * Two sources, in order of accuracy:
 * - "deployments": the repo records production deployments on GitHub
 *   (Deployments API, used by most CD tools and GitHub Environments). Lead
 *   time runs from a PR's first commit to the first successful production
 *   deploy after it merged; failures and recovery come from deployment
 *   statuses.
 * - "merges": no production deployments recorded, so every merge into the
 *   default branch counts as a release. Lead time runs from first commit to
 *   merge; failures are reverts and hotfix PRs; recovery is how long a revert
 *   took after the change it undid, or how long a hotfix PR was open.
 *
 * The result says which source it used, so the dashboard can be honest that
 * the merge-based numbers are an approximation.
 */

export interface DoraPullRequest {
  number: number;
  title: string;
  headRefName: string;
  createdAt: string;
  mergedAt: string;
  /** Authored date of the PR's first commit; falls back to createdAt when unknown. */
  firstCommitAt?: string | null;
}

export interface DoraDeployment {
  createdAt: string;
  environment: string;
  /** Status history, any order: "SUCCESS", "FAILURE", "ERROR", "INACTIVE", "IN_PROGRESS"… */
  statuses: Array<{ state: string; createdAt: string }>;
}

export type DoraBand = 'elite' | 'high' | 'medium' | 'low';

export interface DoraMetric {
  /** null when there's nothing to measure in the window. */
  value: number | null;
  band: DoraBand | null;
  /** How many events the value is based on (deploys, PRs, failures). */
  sample: number;
}

export interface DoraMetrics {
  repo: string;
  windowDays: number;
  source: 'deployments' | 'merges';
  /** Production deploys (or merges) per day. */
  deploymentFrequency: DoraMetric & { total: number };
  /** Median hours from first commit to production (or to merge). */
  leadTimeHours: DoraMetric;
  /** Percent of deploys (or merges) that failed or needed a revert/hotfix. */
  changeFailureRate: DoraMetric & { failures: number };
  /** Median hours to recover from a failure. */
  timeToRestoreHours: DoraMetric;
  /** Plain-words note on how the numbers were measured. */
  basis: string;
  generatedAt: string;
}

const HOUR = 3_600_000;
const PRODUCTION = /\bprod(uction)?\b|\blive\b/i;
const REVERT_TITLE = /^revert\b/i;
const HOTFIX = /\b(hot-?fix|rollback|roll back)\b/i;

const hoursBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / HOUR;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const round = (n: number | null, places = 1) => (n === null ? null : Number(n.toFixed(places)));

/** Bands from the DORA State of DevOps report (2023). */
export function bandFor(metric: 'frequency' | 'leadTime' | 'failureRate' | 'restore', value: number | null): DoraBand | null {
  if (value === null) return null;
  switch (metric) {
    case 'frequency': // deploys per day
      return value >= 1 ? 'elite' : value >= 1 / 7 ? 'high' : value >= 1 / 30 ? 'medium' : 'low';
    case 'leadTime': // hours
      return value < 24 ? 'elite' : value < 24 * 7 ? 'high' : value < 24 * 30 ? 'medium' : 'low';
    case 'failureRate': // percent
      return value <= 5 ? 'elite' : value <= 10 ? 'high' : value <= 15 ? 'medium' : 'low';
    case 'restore': // hours
      return value < 1 ? 'elite' : value < 24 ? 'high' : value < 24 * 7 ? 'medium' : 'low';
  }
}

/** A deployment's final outcome: its newest terminal status. */
function outcome(d: DoraDeployment): { state: 'success' | 'failure' | null; at: string } {
  const terminal = d.statuses
    .filter((s) => /^(SUCCESS|FAILURE|ERROR)$/i.test(s.state))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!terminal) return { state: null, at: d.createdAt };
  return { state: /^SUCCESS$/i.test(terminal.state) ? 'success' : 'failure', at: terminal.createdAt };
}

const startOf = (pr: DoraPullRequest) => pr.firstCommitAt || pr.createdAt;

export function computeDora(input: {
  repo: string;
  windowDays: number;
  now?: Date;
  pullRequests: DoraPullRequest[];
  deployments: DoraDeployment[];
}): DoraMetrics {
  const now = input.now ?? new Date();
  const since = now.getTime() - input.windowDays * 24 * HOUR;
  const inWindow = (iso: string) => Date.parse(iso) >= since && Date.parse(iso) <= now.getTime();
  const prs = input.pullRequests.filter((p) => p.mergedAt && inWindow(p.mergedAt));

  const deploys = input.deployments
    .filter((d) => PRODUCTION.test(d.environment) && inWindow(d.createdAt))
    .map((d) => ({ ...d, ...outcome(d) }))
    .filter((d) => d.state !== null)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const base = { repo: input.repo, windowDays: input.windowDays, generatedAt: now.toISOString() };

  if (deploys.length) {
    const successes = deploys.filter((d) => d.state === 'success');
    const failures = deploys.filter((d) => d.state === 'failure');

    // Lead time: first commit -> first successful production deploy at or after the merge.
    const leads: number[] = [];
    for (const pr of prs) {
      const shipped = successes.find((d) => Date.parse(d.at) >= Date.parse(pr.mergedAt));
      if (shipped) leads.push(hoursBetween(startOf(pr), shipped.at));
    }
    // Restore: a failed deploy -> the next successful one.
    const restores: number[] = [];
    for (const f of failures) {
      const fixed = successes.find((d) => Date.parse(d.at) > Date.parse(f.at));
      if (fixed) restores.push(hoursBetween(f.at, fixed.at));
    }

    const perDay = successes.length / input.windowDays;
    const rate = (failures.length / deploys.length) * 100;
    const lead = median(leads);
    const restore = median(restores);
    return {
      ...base,
      source: 'deployments',
      deploymentFrequency: { value: round(perDay, 2), band: bandFor('frequency', perDay), sample: successes.length, total: successes.length },
      leadTimeHours: { value: round(lead), band: bandFor('leadTime', lead), sample: leads.length },
      changeFailureRate: { value: round(rate), band: bandFor('failureRate', rate), sample: deploys.length, failures: failures.length },
      timeToRestoreHours: { value: round(restore), band: bandFor('restore', restore), sample: restores.length },
      basis: `From ${deploys.length} production deployment${deploys.length === 1 ? '' : 's'} recorded on GitHub and ${prs.length} merged pull request${prs.length === 1 ? '' : 's'}.`,
    };
  }

  // No production deployments recorded: each merge into the default branch is a release.
  const byTitle = new Map(prs.map((p) => [p.title.trim().toLowerCase(), p]));
  const failures: DoraPullRequest[] = [];
  const restores: number[] = [];
  for (const pr of prs) {
    if (REVERT_TITLE.test(pr.title)) {
      failures.push(pr);
      // GitHub's revert button titles it: Revert "<original title>"
      const original = /^revert\s+"(.+)"\s*$/i.exec(pr.title.trim())?.[1];
      const undone = original ? byTitle.get(original.trim().toLowerCase()) : undefined;
      if (undone && Date.parse(undone.mergedAt) <= Date.parse(pr.mergedAt)) restores.push(hoursBetween(undone.mergedAt, pr.mergedAt));
    } else if (HOTFIX.test(pr.title) || HOTFIX.test(pr.headRefName)) {
      failures.push(pr);
      restores.push(hoursBetween(pr.createdAt, pr.mergedAt));
    }
  }

  const perDay = prs.length / input.windowDays;
  const lead = median(prs.map((p) => hoursBetween(startOf(p), p.mergedAt)).filter((h) => h >= 0));
  const rate = prs.length ? (failures.length / prs.length) * 100 : null;
  const restore = median(restores);
  return {
    ...base,
    source: 'merges',
    deploymentFrequency: { value: round(perDay, 2), band: prs.length ? bandFor('frequency', perDay) : null, sample: prs.length, total: prs.length },
    leadTimeHours: { value: round(lead), band: bandFor('leadTime', lead), sample: prs.length },
    changeFailureRate: { value: round(rate), band: bandFor('failureRate', rate), sample: prs.length, failures: failures.length },
    timeToRestoreHours: { value: round(restore), band: bandFor('restore', restore), sample: restores.length },
    basis: `No production deployments are recorded on GitHub for this repository, so each of the ${prs.length} pull request${prs.length === 1 ? '' : 's'} merged into the default branch counts as a release. Failures are reverts and hotfix PRs. Record deployments (GitHub Environments or your CD tool's GitHub integration) for exact numbers.`,
  };
}
