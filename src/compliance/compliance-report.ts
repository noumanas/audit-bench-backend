import { CONTROLS, Framework, TOPICS, TopicId, topicFor, topicsForControl } from './control-map';

const PR_TYPES = new Set(['github_pr', 'gitlab_mr', 'bitbucket_pr']);
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
type Severity = (typeof SEVERITIES)[number];

/** One audit, repository scan or PR review in the window, as loaded by ComplianceService. */
export interface ReviewRecord {
  id: string;
  kind: 'audit' | 'scan';
  label: string;
  sourceType: string | null;
  verdict: string | null;
  createdAt: Date;
  findings: Array<{
    path?: string | null;
    line?: number | null;
    severity: string;
    category: string;
    title: string;
    description?: string;
    rootCause?: string;
  }>;
  secrets: Array<{ path?: string; line?: number; rule?: string }>;
  /** null when the review didn't check dependencies (a PR that touched no dependency file). */
  dependencyVulnerabilities: Array<{ package?: string; severity?: string; range?: string }> | null;
}

export interface EvidenceItem {
  severity: Severity;
  topic: TopicId;
  title: string;
  location: string;
  source: string;
  sourceId: string;
  date: string;
  cwe: string[];
  owasp: string | null;
  /** Controls in the report's framework this item counts toward. */
  controlIds: string[];
}

export interface ControlResult {
  id: string;
  title: string;
  description: string;
  /** attention: open critical/high items; evidence: the control operated with nothing serious; no_activity: nothing in scope. */
  status: 'attention' | 'evidence' | 'no_activity';
  /** Process evidence in plain sentences ("142 pull requests were reviewed before merge."). */
  evidence: string[];
  counts: Record<Severity, number>;
  topics: Array<{ id: TopicId; label: string; count: number }>;
  /** Worst items first, capped; the CSV export has all of them. */
  items: EvidenceItem[];
  totalItems: number;
}

export interface ComplianceReport {
  framework: Framework;
  frameworkName: string;
  windowDays: number;
  generatedAt: string;
  scope: {
    prReviews: number;
    repoScans: number;
    audits: number;
    repositories: number;
    heldBack: number;
    needsWork: number;
    secretsChecks: number;
    dependencyChecks: number;
  };
  summary: { attention: number; evidence: number; noActivity: number; items: number };
  controls: ControlResult[];
  /** Every mapped item, for the CSV export. */
  allItems: EvidenceItem[];
  disclaimer: string;
}

const FRAMEWORK_NAME: Record<Framework, string> = {
  soc2: 'SOC 2 (Trust Services Criteria, Security)',
  iso27001: 'ISO/IEC 27001:2022 Annex A',
};

const ITEMS_PER_CONTROL = 25;

const asSeverity = (s: string | undefined): Severity => {
  const v = (s ?? '').toLowerCase();
  if (v === 'moderate') return 'medium';
  return (SEVERITIES as readonly string[]).includes(v) ? (v as Severity) : 'medium';
};

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function buildComplianceReport(input: {
  framework: Framework;
  windowDays: number;
  records: ReviewRecord[];
  now?: Date;
}): ComplianceReport {
  const { framework, records } = input;
  const now = input.now ?? new Date();

  const controlsOf = (t: TopicId) => (framework === 'soc2' ? TOPICS[t].soc2 : TOPICS[t].iso27001);

  // ---- every finding, secret and vulnerable dependency, placed in a topic ----
  const items: EvidenceItem[] = [];
  for (const r of records) {
    const base = { source: r.label, sourceId: r.id, date: r.createdAt.toISOString().slice(0, 10) };
    for (const f of r.findings) {
      const topic = topicFor(f);
      if (!topic || f.severity === 'info') continue;
      items.push({
        ...base,
        severity: asSeverity(f.severity),
        topic,
        title: f.title,
        location: f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : r.label,
        cwe: TOPICS[topic].cwe,
        owasp: TOPICS[topic].owasp,
        controlIds: controlsOf(topic),
      });
    }
    for (const s of r.secrets) {
      items.push({
        ...base,
        severity: 'high',
        topic: 'secrets',
        title: `Possible secret in code${s.rule ? ` (${s.rule})` : ''}`,
        location: s.path ? `${s.path}${s.line ? `:${s.line}` : ''}` : r.label,
        cwe: TOPICS.secrets.cwe,
        owasp: TOPICS.secrets.owasp,
        controlIds: controlsOf('secrets'),
      });
    }
    for (const v of r.dependencyVulnerabilities ?? []) {
      items.push({
        ...base,
        severity: asSeverity(v.severity),
        topic: 'dependencies',
        title: `Vulnerable dependency: ${v.package ?? 'unknown'}${v.range ? ` ${v.range}` : ''}`,
        location: r.label,
        cwe: TOPICS.dependencies.cwe,
        owasp: TOPICS.dependencies.owasp,
        controlIds: controlsOf('dependencies'),
      });
    }
  }
  const rank = (s: Severity) => SEVERITIES.indexOf(s);
  items.sort((a, b) => rank(a.severity) - rank(b.severity) || b.date.localeCompare(a.date));

  // ---- process evidence: what ran, and what it stopped ----
  const prs = records.filter((r) => r.sourceType && PR_TYPES.has(r.sourceType));
  const repoScans = records.filter((r) => r.kind === 'scan' && !(r.sourceType && PR_TYPES.has(r.sourceType)));
  const audits = records.filter((r) => r.kind === 'audit');
  const scans = records.filter((r) => r.kind === 'scan');
  const scope = {
    prReviews: prs.length,
    repoScans: repoScans.length,
    audits: audits.length,
    repositories: new Set(scans.map((r) => r.label.replace(/\s*[#!].*$/, ''))).size,
    heldBack: prs.filter((r) => r.verdict === 'do_not_ship').length,
    needsWork: prs.filter((r) => r.verdict === 'needs_work').length,
    secretsChecks: scans.length,
    dependencyChecks: repoScans.length + prs.filter((r) => r.dependencyVulnerabilities !== null).length,
  };
  const qualityCaught = prs.reduce(
    (n, r) => n + r.findings.filter((f) => f.severity !== 'info' && topicFor(f) === null).length,
    0,
  );

  const processEvidence = {
    change_review: scope.prReviews
      ? [
          `${plural(scope.prReviews, 'pull request')} ${scope.prReviews === 1 ? 'was' : 'were'} reviewed automatically before merge, across ${plural(scope.repositories, 'repository', 'repositories')}.`,
          `${plural(scope.heldBack, 'review')} returned "Do not ship" and ${plural(scope.needsWork, 'review')} "Needs work", flagging the change for fixes before merge.`,
          ...(qualityCaught ? [`${plural(qualityCaught, 'correctness, reliability or design issue')} raised on pull requests before merge.`] : []),
        ]
      : [],
    vulnerability_checks:
      scope.secretsChecks || scope.dependencyChecks
        ? [
            `Secrets scanning ran on ${plural(scope.secretsChecks, 'review')} (pull requests and repository scans).`,
            `Dependency vulnerability checks ran on ${plural(scope.dependencyChecks, 'review')} (repository scans and pull requests that changed a dependency file).`,
          ]
        : [],
    security_testing: scope.prReviews + scope.repoScans + scope.audits
      ? [
          `Automated security review (secrets, injection, access control, cryptography, configuration, dependencies) ran on ${plural(scope.prReviews + scope.repoScans + scope.audits, 'change or codebase', 'changes and codebases')}.`,
        ]
      : [],
  };

  // ---- per control ----
  const controls: ControlResult[] = CONTROLS[framework].map((c) => {
    const topics = topicsForControl(framework, c.id);
    const mine = items.filter((i) => topics.includes(i.topic));
    const counts = { critical: 0, high: 0, medium: 0, low: 0 } as Record<Severity, number>;
    for (const i of mine) counts[i.severity]++;
    const evidence = c.process.flatMap((p) => processEvidence[p]);
    // Every review checks for every topic, so any review in the period is evidence the control operated.
    const status: ControlResult['status'] = !records.length
      ? 'no_activity'
      : counts.critical + counts.high > 0
        ? 'attention'
        : 'evidence';
    if (!c.process.length && status === 'evidence') {
      evidence.push(
        mine.length
          ? `${plural(mine.length, 'lower-severity item')} found and reported; none critical or high.`
          : `Reviews in this period checked for these weaknesses and found none.`,
      );
    }
    return {
      id: c.id,
      title: c.title,
      description: c.description,
      status,
      evidence,
      counts,
      topics: topics
        .map((t) => ({ id: t, label: TOPICS[t].label, count: mine.filter((i) => i.topic === t).length }))
        .filter((t) => t.count > 0),
      items: mine.slice(0, ITEMS_PER_CONTROL),
      totalItems: mine.length,
    };
  });

  return {
    framework,
    frameworkName: FRAMEWORK_NAME[framework],
    windowDays: input.windowDays,
    generatedAt: now.toISOString(),
    scope,
    summary: {
      attention: controls.filter((c) => c.status === 'attention').length,
      evidence: controls.filter((c) => c.status === 'evidence').length,
      noActivity: controls.filter((c) => c.status === 'no_activity').length,
      items: items.length,
    },
    controls,
    allItems: items,
    disclaimer:
      'Evidence generated by Audit Bench Ai from automated code reviews. It supports, but does not replace, an assessment by a qualified auditor, and it is not a certification of compliance. Findings are mapped to controls by topic; an auditor should confirm the mapping.',
  };
}
