/**
 * Hard limits on one scan, and a kill switch. Rate limiting (in the tools)
 * keeps any single burst gentle; this bounds the run as a whole, so an agent
 * that keeps finding "one more thing to try" still stops. Every limit is
 * checked before a step runs, and the clock is injected so tests are exact.
 */

export interface BudgetLimits {
  /** Agent loop iterations (one LLM plan + one tool run each). */
  maxSteps: number;
  /** Total HTTP requests the tools may make across the whole scan. */
  maxRequests: number;
  /** Wall-clock cap for the whole scan. */
  maxDurationMs: number;
}

export const DEFAULT_BUDGET: BudgetLimits = {
  maxSteps: 12,
  maxRequests: 2000,
  maxDurationMs: 10 * 60_000,
};

export class BudgetExceededError extends Error {}

export class Budget {
  private steps = 0;
  private requests = 0;
  private readonly startedAt: number;

  constructor(
    private readonly limits: BudgetLimits = DEFAULT_BUDGET,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  /** Call once at the top of each loop iteration; throws when a limit is hit. */
  beginStep(): void {
    if (this.steps >= this.limits.maxSteps) {
      throw new BudgetExceededError(`Step budget reached (${this.limits.maxSteps})`);
    }
    this.assertTime();
    this.steps += 1;
  }

  /** Record requests a tool reports making; throws if it takes the run over budget. */
  addRequests(n: number): void {
    this.requests += Math.max(0, n);
    if (this.requests > this.limits.maxRequests) {
      throw new BudgetExceededError(`Request budget exceeded (${this.limits.maxRequests})`);
    }
  }

  assertTime(): void {
    if (this.now() - this.startedAt >= this.limits.maxDurationMs) {
      throw new BudgetExceededError(`Time budget reached (${this.limits.maxDurationMs} ms)`);
    }
  }

  /** How much is left — handy to show the model so it paces itself. */
  get remaining(): { steps: number; requests: number; ms: number } {
    return {
      steps: Math.max(0, this.limits.maxSteps - this.steps),
      requests: Math.max(0, this.limits.maxRequests - this.requests),
      ms: Math.max(0, this.limits.maxDurationMs - (this.now() - this.startedAt)),
    };
  }

  get requestsUsed(): number {
    return this.requests;
  }

  get stepsUsed(): number {
    return this.steps;
  }
}

/**
 * A scan-wide stop. The orchestrator/dashboard's "stop" button backs this; the
 * agent checks it before every step and every tool run, so a run can be killed
 * within one step rather than waiting for the budget to run out.
 */
export interface KillSwitch {
  aborted(): boolean | Promise<boolean>;
}

export const neverKill: KillSwitch = { aborted: () => false };
