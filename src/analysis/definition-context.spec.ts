import { calledNames, cutDefinition, definitionContextFor, importsOf } from './definition-context';
import { ScannedFile } from './types';

const file = (path: string, lines: string[], changedRanges?: Array<{ start: number; end: number }>): ScannedFile => ({
  path,
  content: lines.join('\n'),
  changedRanges,
});

describe('calledNames', () => {
  it('reads plain, qualified and constructor calls, skipping built-ins and text in strings', () => {
    const code = [
      'const user = await loadUser(id);',
      'log("would call dropTable(x) here"); // and cleanup() later',
      'const v = new Validator(rules); utils.escapeHtml(v.check<string>(name));',
      'console.log(JSON.stringify(user));',
    ].join('\n');
    expect(calledNames(code, [{ start: 1, end: 4 }], 'js')).toEqual([
      { name: 'loadUser' },
      { name: 'log' },
      { receiver: 'utils', name: 'escapeHtml' },
      { receiver: 'v', name: 'check' },
      { name: 'Validator' },
    ]);
  });
});

describe('calledNames in interpolated strings', () => {
  it('reads calls inside Python f-strings and C# interpolated strings, not plain ones', () => {
    expect(calledNames('msg = f"Hi {escape_name(user)}" + "x(y)"', [{ start: 1, end: 1 }], 'py')).toEqual([{ name: 'escape_name' }]);
    expect(calledNames('var s = $"Hi {Sanitize(name)}";', [{ start: 1, end: 1 }], 'cs')).toEqual([{ name: 'Sanitize' }]);
  });
});

describe('importsOf', () => {
  const paths = new Set(['src/lib/html.ts', 'src/db/index.ts', 'src/auth.ts', 'app/validators.py', 'app/services/__init__.py', 'app/services/billing.py']);

  it('resolves relative, aliased and ESM ".js" imports, and skips packages', () => {
    const f = file('src/api/users.ts', [
      "import express from 'express';",
      "import { escapeHtml, strip as stripTags } from '../lib/html.js';",
      "import * as db from '@/db';",
      "const { requireUser } = require('../auth');",
    ]);
    const map = importsOf(f, 'js', paths);
    expect(map.get('express')).toBeUndefined();
    expect(map.get('escapeHtml')).toEqual({ module: 'src/lib/html.ts', name: 'escapeHtml' });
    expect(map.get('stripTags')).toEqual({ module: 'src/lib/html.ts', name: 'strip' });
    expect(map.get('db')).toEqual({ module: 'src/db/index.ts' });
    expect(map.get('requireUser')).toEqual({ module: 'src/auth.ts', name: 'requireUser' });
  });

  it('resolves Python relative and absolute imports, telling modules from names', () => {
    const f = file('app/views.py', [
      'import requests',
      'from .validators import check_id, clean as clean_input',
      'from app.services import billing',
    ]);
    const map = importsOf(f, 'py', paths);
    expect(map.get('requests')).toBeUndefined();
    expect(map.get('check_id')).toEqual({ module: 'app/validators.py', name: 'check_id' });
    expect(map.get('clean_input')).toEqual({ module: 'app/validators.py', name: 'clean' });
    expect(map.get('billing')).toEqual({ module: 'app/services/billing.py' });
  });
});

describe('cutDefinition', () => {
  it('takes a brace body with its doc comment, and a Python body by indentation', () => {
    const ts = ['/** Escapes HTML. */', 'export function esc(s: string) {', '  if (!s) { return ""; }', '  return s;', '}', 'const after = 1;'];
    expect(cutDefinition(ts, 1, 'js')).toEqual({ from: 0, to: 4, cut: 0 });
    const py = ['@cache', 'def check(x,', '          y):', '    if x:', '', '        return y', 'other = 1'];
    expect(cutDefinition(py, 1, 'py')).toEqual({ from: 0, to: 5, cut: 0 });
  });

  it('cuts a long definition and reports how much was left out', () => {
    const long = ['function big() {', ...Array.from({ length: 50 }, (_, i) => `  step${i}();`), '}'];
    expect(cutDefinition(long, 0, 'js')).toEqual({ from: 0, to: 29, cut: 22 });
  });
});

describe('definitionContextFor', () => {
  const html = file('src/lib/html.ts', [
    'export function escapeHtml(s: string): string {',
    "  return s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);",
    '}',
  ]);

  it('shows an imported helper the changed line calls', () => {
    const changed = file(
      'src/api/render.ts',
      ["import { escapeHtml } from '../lib/html';", '', 'export function render(name: string) {', '  return `<b>${escapeHtml(name)}</b>`;', '}'],
      [{ start: 4, end: 4 }],
    );
    const out = definitionContextFor(changed, [html, changed]);
    expect(out).toContain('`escapeHtml` (src/lib/html.ts, line 1)');
    expect(out).toContain('2 |   return s.replace(');
  });

  // The reported false positive: a guard defined far below the change was invisible to the reviewer.
  it('shows a helper elsewhere in the same file, but not one already in view', () => {
    const lines = [
      'class Orders:',
      '    def cancel(self, order_id):',
      '        self._require_owner(order_id)',
      '        self._near()',
      '        return self.repo.delete(order_id)',
      '',
      '    def _near(self):',
      '        pass',
      ...Array.from({ length: 30 }, (_, i) => `    # filler ${i}`),
      '    def _require_owner(self, order_id):',
      '        if not self.user.owns(order_id):',
      '            raise PermissionError(order_id)',
    ];
    const changed = file('app/orders.py', lines, [{ start: 3, end: 5 }]);
    const out = definitionContextFor(changed, [changed]);
    expect(out).toContain('`_require_owner` (this file, line 39)');
    expect(out).toContain('raise PermissionError(order_id)');
    expect(out).not.toContain('`_near`');
  });

  it("doesn't guess: a method on an object of unknown type, or a name defined in two places", () => {
    const a = file('src/a.ts', ['export function query(sql: string) {', '  return sql;', '}']);
    const b = file('src/b.ts', ['export function normalize(x: string) {', '  return x;', '}']);
    const c = file('src/c.ts', ['export function normalize(x: string) {', '  return x.trim();', '}']);
    const changed = file('src/svc.ts', ['export function go(db: Db, x: string) {', '  return db.query(normalize(x));', '}'], [{ start: 2, end: 2 }]);
    expect(definitionContextFor(changed, [a, b, c, changed])).toBe('');
  });

  it('uses a function defined in exactly one place in the repository', () => {
    const only = file('src/money.ts', ['export function toCents(amount: number) {', '  return Math.round(amount * 100);', '}']);
    const changed = file('src/pay.ts', ['export function pay(a: number) {', '  return charge(toCents(a));', '}'], [{ start: 2, end: 2 }]);
    expect(definitionContextFor(changed, [only, changed])).toContain('`toCents` (src/money.ts, line 1)');
  });

  it("resolves Go package calls by the package's directory", () => {
    const store = file('internal/store/user.go', ['func FindUser(id string) (*User, error) {', '\treturn nil, ErrNotFound', '}']);
    const other = file('internal/cache/user.go', ['func FindUser(id string) *User {', '\treturn nil', '}']);
    const changed = file('cmd/api/main.go', ['func handler() {', '\tu, err := store.FindUser(id)', '}'], [{ start: 2, end: 2 }]);
    const out = definitionContextFor(changed, [store, other, changed]);
    expect(out).toContain('`store.FindUser` (internal/store/user.go, line 1)');
    expect(out).not.toContain('internal/cache');
  });

  it('gives nothing for a file outside a pull request or in an unknown language', () => {
    expect(definitionContextFor(file('a.ts', ['f()']), [])).toBe('');
    expect(definitionContextFor(file('a.txt', ['f()'], [{ start: 1, end: 1 }]), [])).toBe('');
  });
});
