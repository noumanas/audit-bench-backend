import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { LlmService } from '../llm/llm.service';
import { TokenUsage, ZERO_USAGE, addUsage } from '../common/types';
import { Budget, BudgetExceededError, BudgetLimits, DEFAULT_BUDGET, KillSwitch, neverKill } from './budget';
import { PinnedTarget, Resolver, VerifiedTarget, pinTarget } from './target-guard';
import { ATTACK_TOOLS, AttackContext, AttackTool, ScanEvent, ToolFinding } from './tool-belt';
import { AgentStepRecord, stepPrompt, summariseFindings, systemPrompt, triagePrompt } from './attack-agent.prompts';
import { ConfirmedFinding, ScanReport, agentActionSchema, triageSchema } from './attack-agent.types';

export interface RunScanInput {
  /** A hostname the customer has already verified + its allowed paths. */
  target: VerifiedTarget;
  /** Optional: focus the agent, e.g. "the /orders route changed in PR #12". */
  objective?: string;
  provider?: string;
  budget?: Partial<BudgetLimits>;
  killSwitch?: KillSwitch;
  /** Live feed for the dashboard. */
  onEvent?: (event: ScanEvent) => void;
}

/**
 * The LLM layer of the dynamic security scanner. It drives the attack tools
 * in a bounded loop: each step it asks the model for the next action, runs the
 * chosen tool (never a host or URL the model supplies — only the tool's
 * declared args), feeds the result back as untrusted data, and stops when the
 * model is done or a budget/kill limit is hit. Candidate findings are then
 * triaged one by one, so only confirmed issues are returned.
 *
 * It does no HTTP itself and holds no target state — the TargetGuard pins the
 * host, the tools act, and the Budget/KillSwitch bound the run. Persistence,
 * the queue/orchestrator and the finding→code mapper are separate layers that
 * sit around this one.
 */
@Injectable()
export class AttackAgentService {
  private readonly logger = new Logger(AttackAgentService.name);

  constructor(
    private readonly llm: LlmService,
    @Inject(ATTACK_TOOLS) private readonly tools: AttackTool[],
    /** Injectable so tests resolve without touching the network; unset in production. */
    @Optional() private readonly resolver?: Resolver,
  ) {}

  async runScan(input: RunScanInput): Promise<ScanReport> {
    const provider = this.llm.resolveProvider(input.provider);
    const target = await pinTarget(input.target, this.resolver);
    const budget = new Budget({ ...DEFAULT_BUDGET, ...input.budget });
    const killSwitch = input.killSwitch ?? neverKill;

    const emit = (event: Omit<ScanEvent, 'at'>) => {
      const full: ScanEvent = { at: new Date().toISOString(), ...event };
      if (event.level === 'error') this.logger.warn(`[${target.hostname}] ${event.message}`);
      input.onEvent?.(full);
    };

    const ctx: AttackContext = { target, budget, killSwitch, emit };
    const toolsByName = new Map(this.tools.map((t) => [t.name, t]));

    const history: AgentStepRecord[] = [];
    const candidates: ToolFinding[] = [];
    let usage: TokenUsage = ZERO_USAGE;
    let lastToolOutput: string | undefined;
    let stoppedBecause: ScanReport['stoppedBecause'] = 'agent_finished';
    let summary = '';

    emit({ level: 'info', message: `Scan armed against ${target.baseUrl} (pinned ${target.ip})` });

    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (await killSwitch.aborted()) {
          stoppedBecause = 'killed';
          break;
        }
        budget.beginStep(); // throws BudgetExceededError when a limit is hit

        // Single prompt (system rules + this step), matching how LlmService is
        // used elsewhere; the rules come first so tool output can't precede them.
        const prompt = `${systemPrompt(target, this.tools)}\n\n---\n\n${stepPrompt({
          objective: input.objective,
          history,
          lastToolOutput,
          remaining: budget.remaining,
        })}`;
        const { result: action, usage: planUsage } = await this.llm.completeStructured(
          provider,
          prompt,
          agentActionSchema,
        );
        usage = addUsage(usage, planUsage);

        if (action.done || !action.tool) {
          summary = action.summary || 'Agent finished.';
          break;
        }

        const tool = toolsByName.get(action.tool);
        if (!tool) {
          lastToolOutput = `No tool named "${action.tool}". Available: ${[...toolsByName.keys()].join(', ')}.`;
          emit({ level: 'error', message: lastToolOutput });
          history.push({ tool: action.tool, summary: 'unknown tool', findingCount: 0 });
          continue;
        }

        const parsedArgs = tool.argsSchema.safeParse(action.args);
        if (!parsedArgs.success) {
          lastToolOutput = `Arguments for ${tool.name} were invalid: ${parsedArgs.error.message}`;
          emit({ level: 'error', tool: tool.name, message: lastToolOutput });
          history.push({ tool: tool.name, summary: 'invalid arguments', findingCount: 0 });
          continue;
        }

        if (await killSwitch.aborted()) {
          stoppedBecause = 'killed';
          break;
        }
        emit({ level: 'info', tool: tool.name, message: `Running ${tool.name}` });
        const result = await tool.run(parsedArgs.data, ctx);
        budget.addRequests(result.requestsMade);
        candidates.push(...result.findings);
        for (const f of result.findings) {
          emit({ level: 'finding', tool: tool.name, message: `${f.severity}: ${f.title}`, url: f.url });
        }
        history.push({ tool: tool.name, summary: result.summary, findingCount: result.findings.length });
        lastToolOutput = `${result.summary}\n${result.findings.map((f) => `- [${f.severity}] ${f.title} ${f.url ?? ''}`).join('\n')}`;
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        stoppedBecause = 'budget_exceeded';
        summary = err.message;
        emit({ level: 'info', message: `Stopped: ${err.message}` });
      } else {
        emit({ level: 'error', message: `Scan error: ${(err as Error).message}` });
        throw err;
      }
    }

    const { findings, usage: triageUsage } = await this.triage(provider, candidates, ctx);
    usage = addUsage(usage, triageUsage);

    return {
      target: target.baseUrl,
      provider,
      steps: budget.stepsUsed,
      requestsMade: budget.requestsUsed,
      stoppedBecause,
      summary: summary || summariseFindings(findings),
      candidateCount: candidates.length,
      findings,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    };
  }

  /** Judge each candidate against its own evidence; keep only confirmed ones. */
  private async triage(
    provider: ReturnType<LlmService['resolveProvider']>,
    candidates: ToolFinding[],
    ctx: AttackContext,
  ): Promise<{ findings: ConfirmedFinding[]; usage: TokenUsage }> {
    const findings: ConfirmedFinding[] = [];
    let usage: TokenUsage = ZERO_USAGE;
    for (const candidate of candidates) {
      if (await ctx.killSwitch.aborted()) break;
      try {
        const { result, usage: triageUsage } = await this.llm.completeStructured(
          provider,
          triagePrompt(candidate),
          triageSchema,
        );
        usage = addUsage(usage, triageUsage);
        if (result.confirmed) {
          findings.push({ ...candidate, severity: result.severity, rationale: result.rationale });
        }
      } catch (err) {
        // A triage failure shouldn't drop the finding silently: keep it at its reported severity.
        ctx.emit({ level: 'error', message: `Triage failed for "${candidate.title}": ${(err as Error).message}` });
        findings.push({ ...candidate, rationale: 'Reported by the scanner; automated triage failed.' });
      }
    }
    return { findings, usage };
  }
}
