import { changedSymbols, relatedContextFor } from './related-context';

const ts = [
  'import { db } from "./db";', // 1
  '', // 2
  'export async function chargeCustomer(id: string, cents: number) {', // 3
  '  const customer = await db.find(id);', // 4
  '  return customer.charge(cents);', // 5
  '}', // 6
  '', // 7
  'export const refundOrder = async (orderId: string) => {', // 8
  '  return db.refund(orderId);', // 9
  '};', // 10
].join('\n');

describe('changedSymbols', () => {
  it('finds functions defined on changed lines and the one a hunk sits inside', () => {
    expect(changedSymbols(ts, [{ start: 5, end: 5 }], 'src/billing.ts')).toEqual(['chargeCustomer']);
    expect(changedSymbols(ts, [{ start: 8, end: 9 }], 'src/billing.ts')).toEqual(['refundOrder', 'chargeCustomer']);
  });

  it('ignores comments, and takes nothing from test files', () => {
    const py = '# this helper would (in theory) run\ndef load(x):\n    return x';
    expect(changedSymbols(py, [{ start: 1, end: 1 }], 'app/load.py')).toEqual([]);
    expect(changedSymbols(ts, [{ start: 5, end: 5 }], 'src/billing.test.ts')).toEqual([]);
    expect(changedSymbols('def _convert(df):\n    pass', [{ start: 2, end: 2 }], 'test/unit/test_convert.py')).toEqual(
      [],
    );
  });

  it.each([
    ['pricing.py', 'def apply_discount(order, pct):\n    return order.total * pct', 'apply_discount'],
    ['store.go', 'func (s *Store) SaveOrder(o Order) error {\n\treturn nil', 'SaveOrder'],
    ['config.rs', 'pub async fn load_config(path: &str) -> Config {\n    todo!()', 'load_config'],
    ['Billing.java', '    public Invoice createInvoice(Order order) {\n        return null;', 'createInvoice'],
    ['UserRepo.kt', '    suspend fun fetchUser(id: String): User {\n        return api.get(id)', 'fetchUser'],
  ])('reads a definition in %s', (path, code, name) => {
    expect(changedSymbols(code, [{ start: 2, end: 2 }], path)).toEqual([name]);
  });
});

describe('relatedContextFor', () => {
  const changed = { path: 'src/billing.ts', content: ts, changedRanges: [{ start: 4, end: 5 }] };
  const repo = [
    changed,
    {
      path: 'src/checkout.ts',
      content:
        'import { chargeCustomer } from "./billing";\n\nawait chargeCustomer(user.id, total);\nconst chargeCustomerLabel = 1;',
    },
    { path: 'src/other.ts', content: 'function chargeCustomer() {}\n// chargeCustomer in a comment' },
    { path: 'docs/billing.md', content: 'Call chargeCustomer to bill.' },
  ];

  it('lists call sites in other files, with paths and line numbers', () => {
    const ctx = relatedContextFor(changed, repo);
    expect(ctx).toContain('`chargeCustomer` is used in:');
    // The first call sites come with the lines just before them.
    expect(ctx).toContain('src/checkout.ts, lines 1-1:\n  1 | import { chargeCustomer } from "./billing";');
    expect(ctx).toMatch(/src\/checkout\.ts, lines 1-3:\n(.*\n)*  3 \|\s+await chargeCustomer\(user\.id, total\);/);
    // Whole-word only, never the changed file itself, and not other definitions.
    expect(ctx).not.toContain('chargeCustomerLabel');
    expect(ctx).not.toContain('src/billing.ts');
    expect(ctx).not.toContain('src/other.ts');
    expect(ctx).not.toContain('docs/billing.md');
  });

  // Reported false positive: the bot claimed a caller might sync before writing; both callers,
  // in the same file but outside the review window, wrote first.
  it('shows callers in the same file outside the review window, with what they do first', () => {
    const lines = [
      'export async function syncTallies(ctx, id) {', // 1
      '  const counts = await computeTallies(ctx, id);', // 2  (changed)
      '  return counts;', // 3
      '}', // 4
      ...Array.from({ length: 20 }, (_, i) => `// spacer ${i}`), // 5-24
      'export async function vote(ctx, id, verdict) {', // 25
      '  const existing = await ctx.db.get(id);', // 26
      '  await ctx.db.insert("votes", { id, verdict });', // 27
      '  await syncTallies(ctx, id);', // 28
      '}', // 29
    ];
    const file = { path: 'convex/investigations.ts', content: lines.join('\n'), changedRanges: [{ start: 2, end: 2 }] };
    const ctx = relatedContextFor(file, [file]);
    expect(ctx).toContain('this file, lines 22-28:');
    expect(ctx).toContain('27 |   await ctx.db.insert("votes", { id, verdict });');
    expect(ctx).toContain('28 |   await syncTallies(ctx, id);');
    // Lines already in the review window aren't repeated.
    expect(ctx).not.toContain('this file, lines 1-');
  });

  // Reported on review: four safe callers shown could hide a fifth that triggers the problem.
  it('says whether every call site is shown, so a claim about callers is only ruled out against all of them', () => {
    const callers = Array.from({ length: 6 }, (_, i) => ({ path: `src/c${i}.ts`, content: `import { chargeCustomer } from "./billing";\nchargeCustomer(${i});` }));
    const many = relatedContextFor(changed, [changed, ...callers]);
    expect(many).toMatch(/…and \d+ more call sites not shown\./);
    const one = relatedContextFor(changed, [changed, { path: 'src/only.ts', content: 'chargeCustomer(1);' }]);
    expect(one).toContain('(all 1 call site outside the review window shown)');
  });

  it('is empty when nothing else uses the change', () => {
    expect(relatedContextFor({ ...changed, changedRanges: [{ start: 9, end: 9 }] }, [changed])).toBe('');
  });
});
