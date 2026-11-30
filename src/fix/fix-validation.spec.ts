import { exportedNames, pythonTopLevelNames, validateFix } from './fix-validation';

const lines = (n: number, prefix = 'const v') => Array.from({ length: n }, (_, i) => `${prefix}${i} = ${i};`).join('\n');

describe('validateFix', () => {
  const original = `import { db } from './db';

export function getUser(id: string) {
  return db.query(\`SELECT * FROM users WHERE id = \${id}\`);
}

export const LIMIT = 10;
`;

  it('passes a targeted fix that parses and keeps its exports', () => {
    const fixed = original.replace('db.query(`SELECT * FROM users WHERE id = ${id}`)', "db.query('SELECT * FROM users WHERE id = $1', [id])");
    const v = validateFix(original, fixed, 'src/users.ts');
    expect(v.status).toBe('passed');
    expect(v.checks.map((c) => [c.name, c.status])).toEqual([
      ['complete', 'passed'],
      ['syntax', 'passed'],
      ['exports', 'passed'],
    ]);
    expect(v.summary).toMatch(/not been compiled against your project/);
  });

  // Reported by a tester: an AI fix that would not compile.
  it('fails a fix with a syntax error', () => {
    const fixed = original.replace("db.query(`SELECT * FROM users WHERE id = ${id}`);", "db.query('SELECT * FROM users WHERE id = $1', [id];");
    const v = validateFix(original, fixed, 'src/users.ts');
    expect(v.status).toBe('failed');
    expect(v.checks.find((c) => c.name === 'syntax')?.status).toBe('failed');
    expect(v.summary).toMatch(/Don't commit it as is/);
  });

  it('fails a fix that drops an export', () => {
    const fixed = original.replace('export const LIMIT = 10;\n', '');
    const v = validateFix(original, fixed, 'src/users.ts');
    expect(v.status).toBe('failed');
    expect(v.checks.find((c) => c.name === 'exports')?.detail).toMatch(/LIMIT/);
  });

  it('fails a fix that returns the file unchanged', () => {
    expect(validateFix(original, original + '\n', 'src/users.ts').checks[0]).toMatchObject({ name: 'changed', status: 'failed' });
  });

  it('fails a truncated file and a placeholder comment', () => {
    const long = lines(40);
    expect(validateFix(long, lines(10), 'a.ts').checks.find((c) => c.name === 'complete')?.status).toBe('failed');
    const elided = long.replace('const v5 = 5;', 'const v5 = 6;\n// ... rest of the file unchanged');
    expect(validateFix(long, elided, 'a.ts').checks.find((c) => c.name === 'complete')?.status).toBe('failed');
  });

  it('warns when the fix rewrites most of the file', () => {
    const v = validateFix(lines(30), lines(30, 'let w'), 'a.js');
    expect(v.status).toBe('passed');
    expect(v.checks.find((c) => c.name === 'size')?.status).toBe('warning');
  });

  it('only counts syntax errors the fix introduced', () => {
    const broken = 'export const a = (1;\nexport const b = 2;\n';
    const v = validateFix(broken, broken.replace('b = 2', 'b = 3'), 'a.ts');
    expect(v.checks.find((c) => c.name === 'syntax')?.status).toBe('passed');
  });

  it('checks JSX in .tsx and .jsx files', () => {
    const tsx = 'export function A() {\n  return <div>{1}</div>;\n}\n';
    expect(validateFix(tsx, tsx.replace('{1}', '{2}'), 'a.tsx').status).toBe('passed');
    expect(validateFix(tsx, tsx.replace('</div>', '</span>'), 'a.jsx').status).toBe('failed');
  });

  it('checks JSON', () => {
    expect(validateFix('{"a": 1}', '{"a": 2}', 'p.json').status).toBe('passed');
    expect(validateFix('{"a": 1}', '{"a": 2,}', 'p.json').status).toBe('failed');
  });

  it('labels languages it cannot parse as not checked', () => {
    const v = validateFix('x = eval(input())\n', 'x = int(input())\n', 'app.py');
    expect(v.status).toBe('not_checked');
    expect(v.summary).toMatch(/not checked automatically/);
  });
});

describe('validateFix for Python (with Ruff)', () => {
  const original = 'import os\n\nLIMIT = 10\n\ndef run(cmd):\n    return os.system(cmd)\n\ndef _helper():\n    pass\n';
  const fixed = original.replace('return os.system(cmd)', 'return subprocess.run([cmd], check=True)');

  it('passes a fix that parses and keeps its public names', () => {
    const v = validateFix(original, fixed, 'app.py', { pythonSyntax: { before: [], after: [] } });
    expect(v.status).toBe('passed');
  });

  it('fails a fix that introduces a syntax error, but not one that was already there', () => {
    expect(validateFix(original, fixed, 'app.py', { pythonSyntax: { before: [], after: ["line 6: Expected ')'"] } }).status).toBe('failed');
    expect(
      validateFix(original, fixed, 'app.py', { pythonSyntax: { before: ["line 2: Expected ')'"], after: ["line 3: Expected ')'"] } }).status,
    ).toBe('passed');
  });

  it('fails a fix that drops a public top-level name, but ignores private ones', () => {
    const dropped = fixed.replace('LIMIT = 10\n', '').replace('def _helper():\n    pass\n', '');
    const v = validateFix(original, dropped, 'app.py', { pythonSyntax: { before: [], after: [] } });
    expect(v.checks.find((c) => c.name === 'exports')?.detail).toMatch(/LIMIT/);
    expect(v.checks.find((c) => c.name === 'exports')?.detail).not.toMatch(/_helper/);
  });
});

describe('pythonTopLevelNames', () => {
  it('reads top-level defs, classes and assignments, not indented or private ones', () => {
    const code = 'X = 1\ny: int = 2\nasync def f():\n    z = 3\nclass C:\n    pass\n_p = 4\nif X == 1:\n    pass\n';
    expect([...pythonTopLevelNames(code)].sort()).toEqual(['C', 'X', 'f', 'y']);
  });
});

describe('exportedNames', () => {
  it('collects declarations, export lists and defaults', () => {
    const code = `export function f() {}
export class C {}
export const a = 1, b = 2;
export interface I {}
export type T = string;
const x = 1, y = 2;
export { x, y as z };
export default C;
export * from './other';`;
    expect([...exportedNames(code, 'a.ts')].sort()).toEqual(['* from ./other', 'C', 'I', 'T', 'a', 'b', 'default', 'f', 'x', 'z'].sort());
  });
});
