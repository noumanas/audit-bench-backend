import { buildSummaryBody, confidenceScore } from './summary-comment';
import { deterministicChecks } from './pr-insights';
import { PrSnapshot } from '../common/merge-readiness';

const snapshot: PrSnapshot = {
  owner: 'acme',
  repo: 'api',
  number: 9,
  title: 'Restore spelling menus',
  body: 'Fixes #31070',
  url: 'https://github.com/acme/api/pull/9',
  state: 'open',
  merged: false,
  draft: false,
  mergeable: true,
  mergeableState: 'clean',
  baseRef: 'main',
  headRef: 'fix/menus',
  headSha: 'dc6b5aa111',
  additions: 120,
  deletions: 30,
  changedFiles: 3,
  commits: 2,
  checks: { passed: 5, failed: ['tests (3.11)'], pending: [] },
  filesReviewed: 3,
  filesSkipped: 0,
  fetchedAt: '2026-10-21T00:00:00Z',
};

describe('deterministicChecks', () => {
  it('reports conflicts, CI, secrets, blocking issues, tests and size from GitHub state and findings', () => {
    const checks = deterministicChecks(snapshot, {
      findings: [{ severity: 'high' }],
      secrets: 0,
      changedPaths: ['src/menu.ts', 'src/preload.ts'],
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c.status]));
    expect(byName).toEqual({
      'Merge conflicts': 'pass',
      'CI checks': 'fail',
      Secrets: 'pass',
      'Blocking issues': 'warning',
      Tests: 'warning',
      'PR size': 'pass',
    });
    expect(checks.find((c) => c.name === 'CI checks')!.explanation).toBe('1 of 6 failing: tests (3.11).');
  });

  it('passes the tests check when test files changed too, and skips conflicts once merged', () => {
    const checks = deterministicChecks(
      { ...snapshot, state: 'closed', merged: true },
      { findings: [], secrets: 0, changedPaths: ['src/menu.ts', 'src/menu.test.ts'] },
    );
    expect(checks.find((c) => c.name === 'Tests')!.status).toBe('pass');
    expect(checks.some((c) => c.name === 'Merge conflicts')).toBe(false);
  });

  describe('PR size by plan', () => {
    const big = { ...snapshot, additions: 2000, deletions: 280 };
    const size = (pr: typeof snapshot) =>
      deterministicChecks(pr, { findings: [], secrets: 0, changedPaths: [] }).find((c) => c.name === 'PR size')!;

    it('warns on a big PR on the free plan, says what was left out, and how to get it all reviewed', () => {
      const c = size({ ...big, reviewPlan: 'free', filesOverLimit: 12 });
      expect(c.status).toBe('warning');
      expect(c.explanation).toBe(
        '2,280 lines changed, which is hard to review well. The free plan reviews up to a set number of files, so 12 files were not reviewed.',
      );
      expect(c.resolution).toContain('upgrade to Pro');
    });

    it.each(['pro', 'team', 'enterprise'])('never warns on a big PR on %s: it was reviewed in full', (plan) => {
      const c = size({ ...big, reviewPlan: plan, filesOverLimit: 0 });
      expect(c).toEqual({ name: 'PR size', status: 'pass', explanation: '2,280 lines changed, reviewed in full.' });
    });

    it('keeps the old wording for reviews stored before plans were recorded', () => {
      const c = size(big);
      expect(c.status).toBe('warning');
      expect(c.resolution).toBe('Split it into smaller pull requests if you can.');
    });
  });
});

describe('buildSummaryBody', () => {
  const base = {
    verdict: 'needs_work' as const,
    summary: 'Reviewed 3/3 files.',
    scanUrl: 'https://auditbenchai.com/app/repository/1',
    headSha: 'dc6b5aa111',
    findings: [
      {
        path: 'src/menu.ts',
        line: 10,
        endLine: 12,
        severity: 'high',
        title: 'Menu leaks',
        description: 'd',
        suggestedFix: 'f',
      },
    ],
    readiness: { status: 'not_ready' as const, blockers: ['1 CI check failing: tests (3.11).'], notes: [] },
    checks: deterministicChecks(snapshot, {
      findings: [{ severity: 'high', path: 'src/menu.ts', line: 10 }],
      secrets: 0,
      changedPaths: ['src/menu.ts'],
    }),
    insights: {
      walkthrough: 'Restores native spelling menus in editable chat fields.',
      files: [{ path: 'src/menu.ts', summary: 'Routes the context menu | keeps native items.' }],
      mergeRisk: { level: 'minimal' as const, explanation: 'No merge-blocking risk found.' },
      checks: [
        { name: 'Title check' as const, status: 'pass' as const, explanation: 'Clear title.' },
        {
          name: 'Description check' as const,
          status: 'warning' as const,
          explanation: 'No test notes.',
          resolution: 'Say how it was tested.',
        },
      ],
    },
  };

  it('lists findings a second check withdrew, with the reason, so a wrong withdrawal can be challenged', () => {
    const body = buildSummaryBody(
      { ...base, withdrawn: [{ path: 'train.py', line: 40, title: 'eval() runs user input', reason: 'model.eval() is a PyTorch method.' }] },
      { posted: 1 },
    );
    expect(body).toContain('<b>Withdrawn after a second check:</b> 1');
    expect(body).toContain('- `train.py`:40: **eval() runs user input**. model.eval() is a PyTorch method.');
    expect(buildSummaryBody(base, { posted: 1 })).not.toContain('Withdrawn');
  });

  it('lays the comment out like a reviewer bot: button, count, risk, checks, walkthrough, info, prompt, thanks', () => {
    const body = buildSummaryBody(base, { posted: 1 });
    const order = [
      '<!-- audit-bench:summary -->',
      '[![Open in Audit Bench Ai](',
      '**Actionable comments posted: 1**',
      '<summary><b>Merge risk:</b> ⚪ Minimal · up to <code>dc6b5aa</code></summary>',
      '**Merge readiness:** ⛔ Not ready to merge',
      '<summary><b>Pre-merge checks:</b> ✅ 4 · ⚠️ 3 · ❌ 1</summary>',
      '❌ **Failed checks: 1 error, 3 warnings**',
      '| CI checks | ❌ | 1 of 6 failing: tests (3.11). | Open the failing runs on GitHub and fix them before merging. |',
      '| Tests | ⚠️ | 1 source file changed but no test files did.<br>📄 `src/menu.ts` |',
      '| Description check | ⚠️ | No test notes. | Say how it was tested. |',
      '<summary>✅ Passed checks: 4 passed</summary>',
      '<summary>📝 Walkthrough</summary>',
      '| `src/menu.ts` | Routes the context menu \\| keeps native items. |',
      '<summary>ℹ️ Review info</summary>',
      '<summary>🤖 Prompt to fix review comments</summary>',
      'In `@src/menu.ts` around lines 10 - 12: Menu leaks.',
      'Thanks for using [Audit Bench Ai]',
    ];
    let at = -1;
    for (const piece of order) {
      const next = body.indexOf(piece);
      expect({ piece, found: next > at }).toEqual({ piece, found: true });
      at = next;
    }
    expect(body.trim().split('\n').pop()).toMatch(/^<sub>Reviewed by \[Audit Bench Ai\]/);
  });

  it('only promises answers to replies and mentions when the GitHub App can hear them', () => {
    expect(buildSummaryBody(base, { posted: 1 })).toContain('Mention `@auditbench`');
    const viaAccount = buildSummaryBody({ ...base, viaUserAccount: { host: 'github' } }, { posted: 1 });
    expect(viaAccount).not.toContain('@auditbench');
    expect(viaAccount).not.toContain('Reply to any inline comment');
    expect(viaAccount).toContain('Install the Audit Bench Ai GitHub App');
  });

  it('celebrates a clean review and lists blockers when there is no checks table', () => {
    const body = buildSummaryBody(
      {
        verdict: 'pass',
        summary: 's',
        findings: [],
        readiness: { status: 'ready_with_notes', blockers: [], notes: ['CI still running.'] },
      },
      { posted: 0 },
    );
    expect(body).toContain('No actionable comments were generated in this review. 🎉');
    expect(body).toContain('_Worth a look:_\n- CI still running.');
    expect(body).not.toContain('Prompt to fix');
    expect(body).not.toContain('Pre-merge checks');
  });
});

describe('confidence score and findings by priority', () => {
  const f = (severity: string, title: string, line = 3) => ({ path: 'src/a.ts', line, severity, title, description: 'd', suggestedFix: 's', category: 'Security' });
  const base = { verdict: 'needs_work' as const, summary: 's', findings: [] as ReturnType<typeof f>[] };

  it('scores from 5 (nothing to change) down to 1 (several critical findings)', () => {
    expect(confidenceScore({ ...base, verdict: 'pass' })).toMatchObject({ score: 5 });
    expect(confidenceScore({ ...base, findings: [f('low', 'Nit')] })).toMatchObject({ score: 4 });
    expect(confidenceScore({ ...base, findings: [f('high', 'Leak')] })).toMatchObject({ score: 3, advice: 'Fix the high-priority finding before merging.' });
    expect(confidenceScore({ ...base, verdict: 'do_not_ship', findings: [f('critical', 'Anyone can edit any invoice'), f('low', 'Nit')] })).toEqual({
      score: 2,
      advice: 'Do not merge until "Anyone can edit any invoice" is fixed.',
    });
    expect(confidenceScore({ ...base, findings: [f('critical', 'A'), f('critical', 'B')] })).toMatchObject({ score: 1 });
  });

  it('puts the score, the advice and the findings by priority at the top of the summary', () => {
    const body = buildSummaryBody({ ...base, findings: [f('medium', 'Charts miss the first day', 102), f('high', 'Personal history follows team membership', 122)] }, { posted: 2 });
    expect(body).toContain('**Confidence score: 3/5** 🟢🟢🟢⚪⚪');
    expect(body).toContain('**Fix the high-priority finding before merging.**');
    const p1 = body.indexOf('🟠 **P1** 🛡️ Personal history follows team membership · `src/a.ts:122`');
    const p2 = body.indexOf('🟡 **P2** 🛡️ Charts miss the first day · `src/a.ts:102`');
    expect(p1).toBeGreaterThan(-1);
    expect(p2).toBeGreaterThan(p1);
  });

  // Reported by a reviewer: failed CI or a conflict still printed "5/5, safe to merge".
  it('never calls a pull request safe to merge while CI fails or it conflicts', () => {
    const blocked = { ...base, verdict: 'pass' as const, readiness: { status: 'not_ready' as const, blockers: ['1 CI check failing: tests (3.11).'], notes: [] } };
    expect(confidenceScore(blocked)).toEqual({ score: 2, advice: 'Not ready to merge: 1 CI check failing: tests (3.11).' });
    const both = { ...blocked, findings: [f('critical', 'Anyone can edit any invoice')] };
    expect(confidenceScore(both)).toEqual({
      score: 2,
      advice: 'Do not merge until "Anyone can edit any invoice" is fixed. Also not ready to merge: 1 CI check failing: tests (3.11).',
    });
    const conflict = {
      ...base,
      verdict: 'pass' as const,
      checks: [{ name: 'Merge conflicts', status: 'fail' as const, explanation: 'This branch conflicts with main.' }],
    };
    expect(confidenceScore(conflict as never)).toEqual({ score: 2, advice: 'Not ready to merge: Merge conflicts: This branch conflicts with main.' });
  });

  // Reported by Audit Bench Ai on its own PR: an unknown severity sorted ahead of critical.
  it('names a critical finding first, whatever other severities are present', () => {
    const odd = { ...f('info', 'Optional idea'), severity: 'info' };
    const out = confidenceScore({ ...base, findings: [odd, f('critical', 'Anyone can edit any invoice'), f('critical', 'Token logged')] });
    expect(out.advice).toBe('Do not merge until the 2 critical findings are fixed, starting with "Anyone can edit any invoice".');
    const body = buildSummaryBody({ ...base, findings: [odd, f('critical', 'Token logged')] }, { posted: 1 });
    expect(body.indexOf('Token logged')).toBeLessThan(body.indexOf('Optional idea'));
  });

  it('gives no score to a free review made with local checks only', () => {
    expect(buildSummaryBody({ ...base, local: true }, { posted: 0 })).not.toContain('Confidence score');
  });
});

describe('diagram', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { safeMermaid, buildInsightsPrompt } = require('./pr-insights') as typeof import('./pr-insights');
  const flow = 'flowchart LR\n  a["GitHub events"] --> b["Match workspace"]\n  b --> db[("ScanJob")]';
  const insights = {
    walkthrough: 'Adds reports.',
    files: [],
    mergeRisk: { level: 'high' as const, explanation: 'Touches shared review flows.' },
    checks: [],
  };
  const base = { verdict: 'pass' as const, summary: 's', findings: [] };

  it('draws the diagram as a Mermaid block in its own section of the summary', () => {
    const body = buildSummaryBody({ ...base, insights: { ...insights, diagram: flow } }, { posted: 0 });
    expect(body).toContain('<summary>📊 Diagram</summary>');
    expect(body).toContain('```mermaid\nflowchart LR');
    expect(buildSummaryBody({ ...base, insights }, { posted: 0 })).not.toContain('Diagram');
  });

  it('only posts plain flowcharts: no click handlers, links, HTML, config or oversized charts', () => {
    expect(safeMermaid(flow)).toBe(flow);
    expect(safeMermaid('```mermaid\n' + flow + '\n```')).toBe(flow);
    expect(safeMermaid('sequenceDiagram\n a->>b: hi')).toBeNull();
    expect(safeMermaid(flow + '\n  click a "https://evil.example"')).toBeNull();
    expect(safeMermaid('%%{init: {"securityLevel":"loose"}}%%\n' + flow)).toBeNull();
    expect(safeMermaid(flow + '\n  c["<img src=x onerror=alert(1)>"] --> a')).toBeNull();
    expect(safeMermaid('flowchart LR\n' + Array.from({ length: 80 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n'))).toBeNull();
    expect(safeMermaid(null)).toBeNull();
  });

  it('asks for a diagram only when the team has it switched on', () => {
    const opts = {
      snapshot: { owner: 'a', repo: 'b', number: 1, title: 't', headRef: 'h', baseRef: 'm', additions: 1, deletions: 0, changedFiles: 1, body: '' } as never,
      files: [],
      findings: [],
    };
    expect(buildInsightsPrompt({ ...opts, diagram: true })).toContain('"diagram": "a Mermaid flowchart');
    expect(buildInsightsPrompt(opts)).not.toContain('"diagram"');
  });
});
