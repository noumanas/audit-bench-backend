import { Budget, BudgetExceededError } from './budget';

describe('Budget', () => {
  it('allows steps up to the cap, then throws', () => {
    const budget = new Budget({ maxSteps: 2, maxRequests: 100, maxDurationMs: 60_000 });
    budget.beginStep();
    budget.beginStep();
    expect(() => budget.beginStep()).toThrow(BudgetExceededError);
    expect(budget.stepsUsed).toBe(2);
  });

  it('throws once accumulated requests exceed the cap', () => {
    const budget = new Budget({ maxSteps: 10, maxRequests: 100, maxDurationMs: 60_000 });
    budget.addRequests(60);
    expect(() => budget.addRequests(50)).toThrow(BudgetExceededError);
    expect(budget.requestsUsed).toBe(110);
  });

  it('throws when the time budget elapses', () => {
    let now = 1_000;
    const budget = new Budget({ maxSteps: 10, maxRequests: 100, maxDurationMs: 5_000 }, () => now);
    budget.beginStep();
    now = 1_000 + 5_001;
    expect(() => budget.beginStep()).toThrow(BudgetExceededError);
  });

  it('reports what is left', () => {
    let now = 0;
    const budget = new Budget({ maxSteps: 3, maxRequests: 10, maxDurationMs: 10_000 }, () => now);
    budget.beginStep();
    budget.addRequests(4);
    now = 3_000;
    expect(budget.remaining).toEqual({ steps: 2, requests: 6, ms: 7_000 });
  });
});
