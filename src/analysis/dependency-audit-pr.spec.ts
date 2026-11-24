import { auditChangedDependencies, packagesAddedByChange, touchesDependencyFiles } from './dependency-audit';
import { parseAddedLines } from '../common/diff-ranges';
import { deterministicChecks } from '../pr-feedback/pr-insights';
import { PrSnapshot } from '../common/merge-readiness';

describe('parseAddedLines', () => {
  it('returns only the + lines, numbered in the new file, skipping context and removals', () => {
    const patch = ['@@ -10,4 +10,5 @@', ' ctx', '-old', '+new1', '+new2', ' ctx', '\\ No newline at end of file'].join(
      '\n',
    );
    expect(parseAddedLines(patch)).toEqual([11, 12]);
  });
});

describe('packagesAddedByChange', () => {
  const lock = [
    '{', //                                              1
    '  "packages": {', //                                 2
    '    "node_modules/lodash": {', //                    3
    '      "version": "4.17.15",', //                     4  added
    '      "resolved": "x"', //                           5
    '    },', //                                          6
    '    "node_modules/@scope/pkg": {', //                7
    '      "version": "1.0.0"', //                        8  context only
    '    },', //                                          9
    '    "node_modules/a/node_modules/minimist": {', //  10
    '      "version": "0.0.8"', //                       11  added
    '    }', //                                          12
    '  }', //                                            13
    '}', //                                              14
  ].join('\n');

  it('reads npm lockfile versions on added lines only, including nested and scoped packages', () => {
    const pkgs = packagesAddedByChange([
      { path: 'package-lock.json', content: lock, changedRanges: [{ start: 1, end: 14 }], addedLines: [4, 11] },
    ]);
    expect(pkgs).toEqual([
      { name: 'lodash', version: '4.17.15', ecosystem: 'npm' },
      { name: 'minimist', version: '0.0.8', ecosystem: 'npm' },
    ]);
  });

  it('reads exact pins from package.json dependencies, but not ranges or the package\'s own version', () => {
    const content = [
      '{',
      '  "version": "2.0.0",',
      '  "dependencies": {',
      '    "express": "4.17.1",',
      '    "react": "^18.2.0"',
      '  }',
      '}',
    ].join('\n');
    const pkgs = packagesAddedByChange([{ path: 'web/package.json', content, addedLines: [2, 4, 5] }]);
    expect(pkgs).toEqual([{ name: 'express', version: '4.17.1', ecosystem: 'npm' }]);
  });

  it('reads == pins from requirements files and require lines from go.mod', () => {
    const pkgs = packagesAddedByChange([
      { path: 'requirements-dev.txt', content: 'django==3.2.0  # web\nflask>=2.0\n', addedLines: [1, 2] },
      {
        path: 'go.mod',
        content: 'module x\n\nrequire (\n\tgolang.org/x/net v0.7.0\n\tgithub.com/a/b v1.2.3 // indirect\n)\n',
        addedLines: [4, 5],
      },
    ]);
    expect(pkgs).toEqual([
      { name: 'django', version: '3.2.0', ecosystem: 'PyPI' },
      { name: 'golang.org/x/net', version: 'v0.7.0', ecosystem: 'Go' },
      { name: 'github.com/a/b', version: 'v1.2.3', ecosystem: 'Go' },
    ]);
  });

  it('knows when a PR touched no dependency file at all', () => {
    expect(touchesDependencyFiles([{ path: 'src/app.ts', content: '' }])).toBe(false);
    expect(touchesDependencyFiles([{ path: 'api/requirements.txt', content: '' }])).toBe(true);
  });
});

describe('auditChangedDependencies', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('is null for a PR with no dependency changes, and never calls OSV', async () => {
    global.fetch = jest.fn();
    expect(await auditChangedDependencies([{ path: 'src/a.ts', content: 'x', addedLines: [1] }])).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('looks up added versions on OSV and reports each advisory with a plain severity', async () => {
    global.fetch = jest.fn(async (url: string) => {
      const body = String(url).endsWith('/querybatch')
        ? { results: [{ vulns: [{ id: 'GHSA-1' }] }] }
        : { id: 'GHSA-1', summary: 'Prototype pollution', database_specific: { severity: 'MODERATE' } };
      return { ok: true, json: async () => body } as Response;
    }) as unknown as typeof fetch;
    const found = await auditChangedDependencies([
      { path: 'requirements.txt', content: 'pyyaml==5.3\n', addedLines: [1] },
    ]);
    expect(found).toEqual([
      {
        package: 'pyyaml',
        severity: 'medium',
        title: 'Prototype pollution',
        url: 'https://osv.dev/vulnerability/GHSA-1',
        range: '5.3',
      },
    ]);
  });

  it('returns an empty list, not an error, when OSV is unreachable', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await auditChangedDependencies([{ path: 'go.mod', content: 'require a.io/b v1.0.0', addedLines: [1] }])).toEqual(
      [],
    );
  });
});

describe('Dependencies pre-merge check', () => {
  const pr = {
    state: 'open',
    merged: false,
    draft: false,
    mergeable: true,
    mergeableState: 'clean',
    additions: 10,
    deletions: 0,
    checks: { passed: 1, failed: [], pending: [] },
    title: 't',
  } as unknown as PrSnapshot;
  const check = (dependencies?: Array<{ package: string; severity: string; range: string }>) =>
    deterministicChecks(pr, { findings: [], secrets: 0, dependencies, changedPaths: [] }).find(
      (c) => c.name === 'Dependencies',
    );

  it('is left out when the PR touched no dependency file', () => {
    expect(check(undefined)).toBeUndefined();
  });

  it('passes when the added versions have no known vulnerabilities', () => {
    expect(check([])?.status).toBe('pass');
  });

  it('fails on a high-severity advisory and lists each package once, worst first', () => {
    const c = check([
      { package: 'minimist', severity: 'low', range: '0.0.8' },
      { package: 'lodash', severity: 'medium', range: '4.17.15' },
      { package: 'lodash', severity: 'high', range: '4.17.15' },
    ])!;
    expect(c.status).toBe('fail');
    expect(c.explanation).toBe('3 known vulnerabilities in dependencies this PR adds or upgrades.');
    expect(c.files).toEqual(['lodash 4.17.15 (high)', 'minimist 0.0.8 (low)']);
  });

  it('only warns when every advisory is medium or lower', () => {
    expect(check([{ package: 'debug', severity: 'medium', range: '2.6.8' }])?.status).toBe('warning');
  });
});
