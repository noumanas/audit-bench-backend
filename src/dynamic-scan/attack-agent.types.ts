import { z } from "zod";
import { ToolFinding } from "./tool-belt";

/**
 * One agent decision: a short reasoning line, then either a tool to run (with
 * that tool's own arguments) or a decision to finish. `args` is validated
 * loosely here and then re-parsed against the chosen tool's own schema, so a
 * tool can't be called with arguments it never declared.
 */
// Models frequently emit an explicit JSON null for a field they have no value
// for (summary before done, args when no tool). `.default()` only fills in for
// `undefined`, so coerce null → the empty default here rather than throwing.
const nullableString = (fallback = "") =>
  z.preprocess((v) => v ?? fallback, z.string());

export const agentActionSchema = z.object({
  reasoning: nullableString(),
  /** Name of a tool from the belt, or null to stop. */
  tool: z.string().nullable().optional().default(null),
  /** The chosen tool's arguments; shape checked against that tool. */
  args: z.preprocess((v) => v ?? {}, z.record(z.string(), z.any())).default({}),
  /** True when the agent is done. */
  done: z.preprocess((v) => v ?? false, z.boolean()).default(false),
  /** Set when done: a short wrap-up of the run. */
  summary: nullableString(),
});

export type AgentAction = z.infer<typeof agentActionSchema>;

/**
 * Triage of a single tool finding: scanners are noisy, so each candidate is
 * judged against its own evidence before it ever reaches a customer. Only
 * confirmed findings are reported.
 */
export const triageSchema = z.object({
  confirmed: z.boolean(),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  rationale: z.string().min(1),
});

export type Triage = z.infer<typeof triageSchema>;

export interface ConfirmedFinding extends ToolFinding {
  rationale: string;
  /**
   * False when triage didn't actually run for this candidate (an LLM error, or
   * the scan deadline/limit was hit). An untriaged finding is shown as "not
   * verified" and never fails the merge gate on its own.
   */
  triaged?: boolean;
}

export interface ScanReport {
  target: string;
  provider: string;
  steps: number;
  requestsMade: number;
  /**
   * Why the loop ended: the agent finished, a limit stopped it, the kill switch
   * fired, the planning model declined to run any tool (a provider safety
   * refusal), or the scanner tools themselves could not run (e.g. Docker is not
   * available on the host). All reported honestly, never as a clean pass.
   */
  stoppedBecause:
    | "agent_finished"
    | "budget_exceeded"
    | "killed"
    | "planner_declined"
    | "scanner_failed";
  summary: string;
  candidateCount: number;
  /** How many scanner tool runs actually completed — 0 means the target was never tested. */
  scannersRun: number;
  findings: ConfirmedFinding[];
  /** True when triage couldn't cover every candidate (deadline, limit or errors). */
  triageIncomplete: boolean;
  inputTokens: number;
  outputTokens: number;
}
