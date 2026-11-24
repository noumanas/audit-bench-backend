import { CONTROLS, TOPICS, topicFor, topicsForControl } from './control-map';
import { buildComplianceReport, ReviewRecord } from './compliance-report';

const sec = (title: string, description = '') => ({ category: 'Security', title, description });

describe('topicFor', () => {
  it.each([
    ['Secret written in the Terraform code', 'secrets'],
    ['Hard-coded API key in config', 'secrets'],
    ['SQL query built by joining strings', 'injection'],
    ['Unsafe deserialization', 'integrity'],
    ['Script downloaded and run without checking it', 'integrity'],
    ['Storage bucket readable by anyone', 'misconfiguration'],
    ['Container runs as root', 'misconfiguration'],
    ['This endpoint can be called by anyone, with no key or login', 'access'],
    ['TLS certificate checks turned off', 'crypto'],
    ['Encryption at rest turned off', 'crypto'],
    ['Stack trace returned to the client', 'data_exposure'],
    ['Request input parsed without checking it', 'input'],
    ['Something odd about this handler', 'other_security'],
  ])('%s -> %s', (title, topic) => {
    expect(topicFor(sec(title))).toBe(topic);
  });

  it('puts Testing findings under testing and leaves correctness and design findings out', () => {
    expect(topicFor({ category: 'Testing', title: 'No test for the failure path' })).toBe('testing');
    expect(topicFor({ category: 'Logic', title: 'Off-by-one in pagination' })).toBeNull();
    expect(topicFor({ category: 'Performance', title: 'N+1 query' })).toBeNull();
  });
});

describe('control map', () => {
  it('maps every topic to at least one control in each framework, and every control id exists', () => {
    for (const fw of ['soc2', 'iso27001'] as const) {
      const ids = new Set(CONTROLS[fw].map((c) => c.id));
      for (const t of Object.values(TOPICS)) {
        const mapped = fw === 'soc2' ? t.soc2 : t.iso27001;
        expect({ topic: t.id, fw, mapped: mapped.length > 0 }).toEqual({ topic: t.id, fw, mapped: true });
        for (const id of mapped) expect({ topic: t.id, id, exists: ids.has(id) }).toEqual({ topic: t.id, id, exists: true });
      }
    }
  });

  it('knows which topics feed a control', () => {
    expect(topicsForControl('iso27001', 'A.8.8')).toEqual(['dependencies']);
    expect(topicsForControl('soc2', 'CC6.6').sort()).toEqual(['misconfiguration', 'ssrf']);
  });
});

describe('buildComplianceReport', () => {
  const NOW = new Date('2026-11-24T12:00:00Z');
  const rec = (over: Partial<ReviewRecord>): ReviewRecord => ({
    id: 'r1',
    kind: 'scan',
    label: 'acme/api#12',
    sourceType: 'github_pr',
    verdict: 'pass',
    createdAt: new Date('2026-11-20T00:00:00Z'),
    findings: [],
    secrets: [],
    dependencyVulnerabilities: null,
    ...over,
  });

  const records: ReviewRecord[] = [
    rec({
      id: 'pr1',
      verdict: 'do_not_ship',
      findings: [
        { path: 'src/db.ts', line: 10, severity: 'critical', ...sec('SQL query built by joining strings') },
        { path: 'src/list.ts', line: 3, severity: 'medium', category: 'Logic', title: 'Off-by-one' },
        { path: 'src/a.ts', line: 1, severity: 'info', ...sec('Consider a stricter CSP') },
      ],
      secrets: [{ path: 'config/app.json', line: 4, rule: 'Password or Key in Config' }],
      dependencyVulnerabilities: [{ package: 'lodash', severity: 'high', range: '4.17.15' }],
    }),
    rec({ id: 'pr2', label: 'acme/api#13', verdict: 'needs_work' }),
    rec({ id: 'scan1', label: 'acme/web', sourceType: 'github_repo', dependencyVulnerabilities: [] }),
    rec({ id: 'a1', kind: 'audit', label: 'snippet.ts', sourceType: null }),
  ];

  it('summarises what ran and what it stopped', () => {
    const r = buildComplianceReport({ framework: 'soc2', windowDays: 90, records, now: NOW });
    expect(r.scope).toEqual({
      prReviews: 2,
      repoScans: 1,
      audits: 1,
      repositories: 2,
      heldBack: 1,
      needsWork: 1,
      secretsChecks: 3,
      dependencyChecks: 2,
    });
    const cc81 = r.controls.find((c) => c.id === 'CC8.1')!;
    expect(cc81.evidence[0]).toBe('2 pull requests were reviewed automatically before merge, across 2 repositories.');
    expect(cc81.evidence).toContain('1 correctness, reliability or design issue raised on pull requests before merge.');
  });

  it('flags controls with critical or high items, and maps secrets and dependencies to their controls', () => {
    const r = buildComplianceReport({ framework: 'iso27001', windowDays: 90, records, now: NOW });
    const byId = Object.fromEntries(r.controls.map((c) => [c.id, c]));
    expect(byId['A.8.28'].status).toBe('attention'); // injection + secret
    expect(byId['A.8.28'].counts).toEqual({ critical: 1, high: 1, medium: 0, low: 0 });
    expect(byId['A.8.8'].items.map((i) => i.title)).toEqual(['Vulnerable dependency: lodash 4.17.15']);
    expect(byId['A.5.17'].items[0]).toMatchObject({ location: 'config/app.json:4', cwe: ['CWE-798'], severity: 'high' });
    expect(byId['A.8.24'].status).toBe('evidence'); // checked, nothing found
    expect(byId['A.8.24'].evidence).toEqual(['Reviews in this period checked for these weaknesses and found none.']);
    // info-level suggestions are never evidence items
    expect(r.allItems.some((i) => i.title.includes('CSP'))).toBe(false);
    expect(r.allItems[0].severity).toBe('critical');
  });

  it('shows no activity, not a pass, for a period with no reviews', () => {
    const r = buildComplianceReport({ framework: 'soc2', windowDays: 30, records: [], now: NOW });
    expect(r.controls.every((c) => c.status === 'no_activity')).toBe(true);
    expect(r.summary).toEqual({ attention: 0, evidence: 0, noActivity: CONTROLS.soc2.length, items: 0 });
    expect(r.disclaimer).toContain('not a certification');
  });
});
