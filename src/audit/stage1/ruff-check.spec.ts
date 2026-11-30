import { mergeRuffFindings, resetRuffDetection, runRuffCheck, pythonSyntaxErrors, toPythonFindings } from './ruff-check';
import { runPythonCheck } from './python-check';

// Shapes taken from a real Ruff 0.8.4 run.
const at = (row: number) => ({ location: { row, column: 1 } });

describe('toPythonFindings', () => {
  it('maps Ruff messages to findings, with severity by rule', () => {
    const out = toPythonFindings([
      { code: 'S307', message: 'Use of possibly insecure function; consider using `ast.literal_eval`', ...at(3) },
      { code: 'F821', message: 'Undefined name `undefined_thing`', ...at(7) },
      { code: 'B006', message: 'Do not use mutable data structures for argument defaults', ...at(8) },
      { code: 'S602', message: '`subprocess` call with `shell=True` seems safe, but may be changed in the future; consider rewriting without `shell`', ...at(9) },
      { code: null, message: 'SyntaxError: Expected an identifier', ...at(1) },
      { code: 'E999', message: 'SyntaxError: unexpected EOF', ...at(2) },
    ]);
    expect(out.map((f) => [f.ruleId, f.severity, f.title])).toEqual([
      ['ruff/S307', 'error', 'eval() runs code built at runtime'],
      ['ruff/F821', 'error', 'Undefined name'],
      ['ruff/B006', 'warning', 'Mutable default argument'],
      ['ruff/S602', 'warning', 'Shell command run with shell=True'],
      ['ruff/syntax-error', 'error', 'Syntax error'],
      ['ruff/syntax-error', 'error', 'Syntax error'],
    ]);
    expect(out[4].message).toBe('Expected an identifier');
  });
});

describe('mergeRuffFindings', () => {
  const code = ['import pickle', 'model.eval()', 'data = pickle.loads(blob)', 'API_KEY = "sk_live_0123456789abcdef0123"'].join('\n');
  const patterns = runPythonCheck(code, 'app.py');

  it("lets Ruff's syntax-tree rules replace the matching pattern rules, and keeps the rest", () => {
    const ruff = toPythonFindings([{ code: 'S301', message: '`pickle` ... possible security issue', ...at(3) }]);
    const merged = mergeRuffFindings(patterns, ruff);
    expect(merged.map((f) => f.ruleId)).not.toContain('python/no-pickle');
    expect(merged.map((f) => f.ruleId)).toContain('ruff/S301');
    expect(merged.some((f) => f.ruleId.startsWith('python/hardcoded'))).toBe(true);
  });

  it('keeps the pattern rules alone when Ruff is not available', () => {
    expect(mergeRuffFindings(patterns, null)).toBe(patterns);
  });
});

describe('without Ruff installed', () => {
  const saved = process.env.RUFF_PATH;
  beforeAll(() => {
    process.env.RUFF_PATH = '/nonexistent/ruff';
    resetRuffDetection();
  });
  afterAll(() => {
    process.env.RUFF_PATH = saved;
    resetRuffDetection();
  });

  it('returns null instead of failing', async () => {
    await expect(runRuffCheck('x = 1\n', 'a.py')).resolves.toBeNull();
    await expect(pythonSyntaxErrors('def f(:\n', 'a.py')).resolves.toBeNull();
  });
});

// Runs only where Ruff is installed (the production image, or RUFF_PATH set locally).
const RUFF_BIN = process.env.RUFF_TEST_BIN;
(RUFF_BIN ? describe : describe.skip)('with Ruff installed', () => {
  beforeAll(() => {
    process.env.RUFF_PATH = RUFF_BIN;
    resetRuffDetection();
  });

  it('flags eval() but not model.eval(), and finds undefined names', async () => {
    const out = await runRuffCheck('import torch\nmodel = torch.nn.Linear(1, 1)\nmodel.eval()\nx = eval(input())\nprint(missing)\n', 'train.py');
    expect(out?.map((f) => [f.ruleId, f.line])).toEqual([
      ['ruff/S307', 4],
      ['ruff/F821', 5],
    ]);
  });

  it('reports syntax errors', async () => {
    const errors = await pythonSyntaxErrors('def f(:\n    pass\n');
    expect(errors?.length).toBeGreaterThan(0);
    expect(errors?.[0]).toMatch(/^line 1: /);
    expect(await pythonSyntaxErrors('def f():\n    pass\n')).toEqual([]);
  });
});
