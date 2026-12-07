import { z } from 'zod';
import { Budget, KillSwitch } from './budget';
import { PinnedTarget } from './target-guard';

/**
 * The attack tools the agent drives (Nuclei to start). The model only ever
 * chooses a tool name and the tool's own declared arguments — never a host,
 * URL or shell string. The target and the safety context are injected here,
 * out of the model's reach, so the model plans but the vetted tool acts.
 */

export type ScanEventLevel = 'info' | 'finding' | 'error';

/** One line in the live dashboard feed: what the agent is doing on staging, as it happens. */
export interface ScanEvent {
  at: string; // ISO timestamp
  level: ScanEventLevel;
  tool?: string;
  message: string;
  url?: string;
}

export interface AttackContext {
  target: PinnedTarget;
  budget: Budget;
  killSwitch: KillSwitch;
  /** Emits a line to the live feed; no-op by default. */
  emit: (event: Omit<ScanEvent, 'at'>) => void;
}

export interface ToolFinding {
  /** Which tool produced it. */
  tool: string;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  /** Where it was found. */
  url?: string;
  method?: string;
  /** Short proof: the matched request/response or template detail. */
  evidence: string;
}

export interface ToolResult {
  /** A short, model-readable summary of what the run did and found. */
  summary: string;
  findings: ToolFinding[];
  /** Requests the tool made, so the Budget can account for them. */
  requestsMade: number;
}

export interface AttackTool<Args = unknown> {
  readonly name: string;
  /** One line the model sees, describing when to use this tool. */
  readonly description: string;
  /** Validates and types the arguments the model supplies. Never includes a host or URL. */
  readonly argsSchema: z.ZodType<Args>;
  run(args: Args, ctx: AttackContext): Promise<ToolResult>;
}

/** DI token for the registered tool belt. */
export const ATTACK_TOOLS = Symbol('ATTACK_TOOLS');
