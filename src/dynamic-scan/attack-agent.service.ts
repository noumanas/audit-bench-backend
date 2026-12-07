import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { LlmService } from "../llm/llm.service";
import { TokenUsage, ZERO_USAGE, addUsage } from "../common/types";
import {
  Budget,
  BudgetExceededError,
  BudgetLimits,
  DEFAULT_BUDGET,
  KillSwitch,
  neverKill,
} from "./budget";
import { Resolver, VerifiedTarget, pinTarget } from "./target-guard";
import {
  ATTACK_TOOLS,
  AttackContext,
  AttackTool,
  ScanEvent,
  ToolFinding,
} from "./tool-belt";
import {
  AgentStepRecord,
  insistOnScanning,
  stepPrompt,
  summariseFindings,
  systemPrompt,
  triagePrompt,
} from "./attack-agent.prompts";
import {
  ConfirmedFinding,
  ScanReport,
  agentActionSchema,
  triageSchema,
} from "./attack-agent.types";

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
/** Most candidates triage will review per scan; the rest are kept as unverified. */
const TRIAGE_CANDIDATE_CAP = 40;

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

    const emit = (event: Omit<ScanEvent, "at">) => {
      const full: ScanEvent = { at: new Date().toISOString(), ...event };
      if (event.level === "error")
        this.logger.warn(`[${target.hostname}] ${event.message}`);
      input.onEvent?.(full);
    };

    const ctx: AttackContext = { target, budget, killSwitch, emit };
    const toolsByName = new Map(this.tools.map((t) => [t.name, t]));

    const history: AgentStepRecord[] = [];
    const candidates: ToolFinding[] = [];
    let usage: TokenUsage = ZERO_USAGE;
    let lastToolOutput: string | undefined;
    let stoppedBecause: ScanReport["stoppedBecause"] = "agent_finished";
    let scannersRun = 0;
    let summary = "";
    let insisted = false; // whether we've already re-prompted a planner that declined
    let toolFailures = 0; // consecutive tool-run failures (e.g. no Docker on the host)

    emit({
      level: "info",
      message: `Scan armed against ${target.baseUrl} (pinned ${target.ip})`,
    });

    try {
      while (true) {
        if (await killSwitch.aborted()) {
          stoppedBecause = "killed";
          break;
        }
        budget.beginStep(); // throws BudgetExceededError when a limit is hit

        // Single prompt (system rules + this step), matching how LlmService is
        // used elsewhere; the rules come first so tool output can't precede them.
        const stepText = stepPrompt({
          objective: input.objective,
          history,
          lastToolOutput,
          remaining: budget.remaining,
        });
        const prompt = `${systemPrompt(target, this.tools)}\n\n---\n\n${stepText}${
          insisted ? `\n\n${insistOnScanning(this.tools)}` : ""
        }`;
        const { result: action, usage: planUsage } =
          await this.llm.completeStructured(
            provider,
            prompt,
            agentActionSchema,
          );
        usage = addUsage(usage, planUsage);

        if (action.done || !action.tool) {
          // Finishing before any scanner ran is almost always a provider safety
          // refusal, not a real decision. Re-prompt firmly once; if it still
          // won't pick a tool, record it honestly rather than as a clean pass.
          if (scannersRun === 0 && !insisted) {
            insisted = true;
            this.logger.warn(
              `[${target.baseUrl}] Planner declined before scanning; re-prompting. Said: ${action.summary ?? ""}`,
            );
            emit({
              level: "info",
              message: "Planner declined to start; re-prompting once.",
            });
            continue;
          }
          if (scannersRun === 0) {
            stoppedBecause = "planner_declined";
            summary =
              "The planning model declined to run any scanner, so the target was not tested. This is a provider safety refusal; configure a provider/model that permits authorized security testing for scans.";
            this.logger.warn(
              `[${target.baseUrl}] Planner refused to scan after re-prompt: ${action.summary ?? ""}`,
            );
            break;
          }
          summary = action.summary || "Agent finished.";
          break;
        }

        const tool = toolsByName.get(action.tool);
        if (!tool) {
          lastToolOutput = `No tool named "${action.tool}". Available: ${[...toolsByName.keys()].join(", ")}.`;
          emit({ level: "error", message: lastToolOutput });
          history.push({
            tool: action.tool,
            summary: "unknown tool",
            findingCount: 0,
          });
          continue;
        }

        const parsedArgs = tool.argsSchema.safeParse(action.args);
        if (!parsedArgs.success) {
          lastToolOutput = `Arguments for ${tool.name} were invalid: ${parsedArgs.error.message}`;
          emit({ level: "error", tool: tool.name, message: lastToolOutput });
          history.push({
            tool: tool.name,
            summary: "invalid arguments",
            findingCount: 0,
          });
          continue;
        }

        if (await killSwitch.aborted()) {
          stoppedBecause = "killed";
          break;
        }
        emit({
          level: "info",
          tool: tool.name,
          message: `Running ${tool.name}`,
        });
        let result: Awaited<ReturnType<typeof tool.run>>;
        try {
          result = await tool.run(parsedArgs.data, ctx);
        } catch (toolErr) {
          // A limit/abort is handled by the outer loop, not as a tool failure.
          if (toolErr instanceof BudgetExceededError) throw toolErr;
          // A tool failure (e.g. Docker missing, image pull failed, scope error)
          // is not fatal to the scan: feed it back so the planner can try another
          // tool or finish, rather than crashing the whole run. But a setup
          // problem recurs every step, so stop after a couple and report honestly.
          toolFailures += 1;
          const msg = (toolErr as Error).message;
          lastToolOutput = `${tool.name} could not run: ${msg}`;
          emit({ level: "error", tool: tool.name, message: lastToolOutput });
          history.push({
            tool: tool.name,
            summary: `failed: ${msg}`,
            findingCount: 0,
          });
          this.logger.warn(
            `[${target.baseUrl}] Tool ${tool.name} failed: ${msg}`,
          );
          if (toolFailures >= 2 && scannersRun === 0) {
            stoppedBecause = "scanner_failed";
            summary = `No scanner could run against ${target.baseUrl}. Last error: ${msg}`;
            break;
          }
          continue;
        }
        toolFailures = 0;
        scannersRun += 1;
        budget.addRequests(result.requestsMade);
        candidates.push(...result.findings);
        for (const f of result.findings) {
          emit({
            level: "finding",
            tool: tool.name,
            message: `${f.severity}: ${f.title}`,
            url: f.url,
          });
        }
        history.push({
          tool: tool.name,
          summary: result.summary,
          findingCount: result.findings.length,
        });
        lastToolOutput = `${result.summary}\n${result.findings.map((f) => `- [${f.severity}] ${f.title} ${f.url ?? ""}`).join("\n")}`;
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        stoppedBecause = "budget_exceeded";
        summary = err.message;
        emit({ level: "info", message: `Stopped: ${err.message}` });
      } else {
        emit({
          level: "error",
          message: `Scan error: ${(err as Error).message}`,
        });
        throw err;
      }
    }

    const {
      findings,
      usage: triageUsage,
      incomplete,
    } = await this.triage(provider, candidates, ctx);
    usage = addUsage(usage, triageUsage);

    return {
      target: target.baseUrl,
      provider,
      steps: budget.stepsUsed,
      requestsMade: budget.requestsUsed,
      stoppedBecause,
      summary: summary || summariseFindings(findings),
      candidateCount: candidates.length,
      scannersRun,
      findings,
      triageIncomplete: incomplete,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    };
  }

  /**
   * Judge each candidate against its own evidence. Triage is itself bounded —
   * it stops at the scan's time budget, a candidate cap, or the kill switch —
   * so a scan with many findings can't keep spending after maxDurationMs. A
   * candidate that is never actually triaged (deadline, cap, or an LLM error)
   * is kept as an untriaged, "not verified" finding, never a confirmed exploit.
   */
  private async triage(
    provider: ReturnType<LlmService["resolveProvider"]>,
    candidates: ToolFinding[],
    ctx: AttackContext,
  ): Promise<{
    findings: ConfirmedFinding[];
    usage: TokenUsage;
    incomplete: boolean;
  }> {
    const findings: ConfirmedFinding[] = [];
    let usage: TokenUsage = ZERO_USAGE;
    let incomplete = false;

    const unreviewed = (candidate: ToolFinding, why: string) =>
      findings.push({ ...candidate, triaged: false, rationale: why });

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const outOfTime = ctx.budget.remaining.ms <= 0;
      const aborted = await ctx.killSwitch.aborted();
      if (aborted || outOfTime || i >= TRIAGE_CANDIDATE_CAP) {
        // Everything from here on goes unreviewed rather than silently dropped.
        incomplete = true;
        const why = aborted
          ? "scan stopped"
          : outOfTime
            ? "scan time budget reached"
            : "triage candidate limit reached";
        ctx.emit({
          level: "info",
          message: `Triage stopped early (${why}); ${candidates.length - i} finding(s) left unverified`,
        });
        for (let j = i; j < candidates.length; j++)
          unreviewed(candidates[j], `Not verified — ${why}.`);
        break;
      }
      try {
        const { result, usage: triageUsage } =
          await this.llm.completeStructured(
            provider,
            triagePrompt(candidate),
            triageSchema,
          );
        usage = addUsage(usage, triageUsage);
        if (result.confirmed) {
          findings.push({
            ...candidate,
            severity: result.severity,
            rationale: result.rationale,
            triaged: true,
          });
        }
      } catch (err) {
        // Don't confirm what we couldn't check: keep it as an untriaged finding.
        incomplete = true;
        ctx.emit({
          level: "error",
          message: `Triage failed for "${candidate.title}": ${(err as Error).message}`,
        });
        unreviewed(candidate, "Not verified — automated triage failed.");
      }
    }
    return { findings, usage, incomplete };
  }
}
