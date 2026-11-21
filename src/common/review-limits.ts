/**
 * How much of a pull request each plan reviews. Free keeps the cost caps
 * (MAX_SCAN_FILES / MAX_FILE_SIZE_BYTES, default 40 files of up to 200 KB);
 * paid plans review large pull requests in full. Only the changed lines go
 * to the AI, so a bigger file costs by the size of its change, not the file.
 */
export interface ReviewLimits {
  plan: string;
  paid: boolean;
  maxFiles: number;
  maxFileBytes: number;
}

const PAID: Record<string, { maxFiles: number; maxFileBytes: number }> = {
  pro: { maxFiles: 150, maxFileBytes: 500_000 },
  team: { maxFiles: 300, maxFileBytes: 750_000 },
  enterprise: { maxFiles: 500, maxFileBytes: 1_000_000 },
};

export function reviewLimitsFor(plan: string, free: { maxFiles: number; maxFileBytes: number }): ReviewLimits {
  const paid = PAID[plan];
  return paid ? { plan, paid: true, ...paid } : { plan: 'free', paid: false, ...free };
}

export function isPaidPlan(plan: string | undefined): boolean {
  return Boolean(plan && plan in PAID);
}
