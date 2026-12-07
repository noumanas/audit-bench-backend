import { z } from "zod";
import { LlmService } from "../llm/llm.service";
import { AttackAgentService } from "./attack-agent.service";
import {
  AttackContext,
  AttackTool,
  ToolFinding,
  ToolResult,
} from "./tool-belt";
import { Resolver } from "./target-guard";

const usage = { inputTokens: 1, outputTokens: 1 };
const resolver: Resolver = async () => ["93.184.216.34"]; // public IP, offline

/** A fake LlmService that returns queued structured results, in order, with no network. */
function fakeLlm(queue: unknown[]) {
  const completeStructured = jest.fn(async () => {
    if (!queue.length) throw new Error("fakeLlm ran out of queued responses");
    const next = queue.shift();
    if (next instanceof Error) throw next; // lets a test simulate a triage failure
    return { result: next, usage };
  });
  return {
    resolveProvider: (p?: string) => (p ?? "local") as never,
    completeStructured,
  } as unknown as LlmService & { completeStructured: jest.Mock };
}

/** A tool that records how it was called and returns the findings it was given. */
function mockTool(
  findings: ToolFinding[],
): AttackTool & { calls: AttackContext[] } {
  const calls: AttackContext[] = [];
  return {
    name: "mock",
    description: "test tool",
    argsSchema: z.object({}).passthrough(),
    calls,
    async run(_args, ctx): Promise<ToolResult> {
      calls.push(ctx);
      return { summary: "ran", findings, requestsMade: 3 };
    },
  };
}

/** A tool that always throws, to model an infra failure (e.g. no Docker). */
function failingTool(message: string): AttackTool {
  return {
    name: "mock",
    description: "test tool",
    argsSchema: z.object({}).passthrough(),
    run(): Promise<ToolResult> {
      return Promise.reject(new Error(message));
    },
  };
}

const finding = (over: Partial<ToolFinding> = {}): ToolFinding => ({
  tool: "mock",
  title: "Something",
  severity: "high",
  url: "https://staging.acme.io/api",
  evidence: "proof",
  ...over,
});

const useTool = {
  reasoning: "try the tool",
  tool: "mock",
  args: {},
  done: false,
  summary: "",
};
const finish = {
  reasoning: "done",
  tool: null,
  args: {},
  done: true,
  summary: "all done",
};
const triage = (confirmed: boolean, severity = "high") => ({
  confirmed,
  severity,
  rationale: "because",
});

const input = {
  target: { hostname: "staging.acme.io" },
  provider: "local" as string,
};

describe("AttackAgentService.runScan", () => {
  it("runs tools, triages candidates, and reports only confirmed findings", async () => {
    const llm = fakeLlm([useTool, finish, triage(true), triage(false)]);
    const tool = mockTool([
      finding({ title: "Real" }),
      finding({ title: "Noise" }),
    ]);
    const events: string[] = [];

    const report = await new AttackAgentService(llm, [tool], resolver).runScan({
      ...input,
      onEvent: (e) => events.push(`${e.level}:${e.message}`),
    });

    expect(report.candidateCount).toBe(2);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      title: "Real",
      rationale: "because",
    });
    expect(report.stoppedBecause).toBe("agent_finished");
    expect(report.steps).toBe(2); // one tool step, one finish step
    expect(report.target).toBe("https://staging.acme.io");
    expect(report.inputTokens).toBeGreaterThan(0);
    expect(events.some((e) => e.startsWith("finding:"))).toBe(true);
  });

  it("keeps a finding as unverified (not confirmed) when triage fails", async () => {
    const llm = fakeLlm([useTool, finish, new Error("model down")]);
    const tool = mockTool([
      finding({ title: "Maybe-SQLi", severity: "critical" }),
    ]);
    const report = await new AttackAgentService(llm, [tool], resolver).runScan(
      input,
    );

    expect(report.triageIncomplete).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].triaged).toBe(false); // never silently confirmed
  });

  it("gives the tool the pinned target, never a model-supplied host", async () => {
    const llm = fakeLlm([useTool, finish]);
    const tool = mockTool([]);
    await new AttackAgentService(llm, [tool], resolver).runScan(input);
    expect(tool.calls[0].target).toMatchObject({
      hostname: "staging.acme.io",
      ip: "93.184.216.34",
    });
  });

  it("stops on the step budget and still triages what it found", async () => {
    const llm = fakeLlm([useTool, triage(true)]); // only one plan call fits in a 1-step budget
    const tool = mockTool([finding()]);
    const report = await new AttackAgentService(llm, [tool], resolver).runScan({
      ...input,
      budget: { maxSteps: 1 },
    });
    expect(report.stoppedBecause).toBe("budget_exceeded");
    expect(report.findings).toHaveLength(1);
    expect(tool.calls).toHaveLength(1);
  });

  it("recovers when the model names a tool that does not exist, then runs a real one", async () => {
    const llm = fakeLlm([
      { ...useTool, tool: "ghost" },
      useTool,
      finish,
      triage(true),
    ]);
    const tool = mockTool([finding()]);
    const report = await new AttackAgentService(llm, [tool], resolver).runScan(
      input,
    );
    expect(report.stoppedBecause).toBe("agent_finished");
    expect(tool.calls).toHaveLength(1); // recovered from the bad name and ran the real tool
  });

  it("re-prompts once, then reports planner_declined when the model never runs a scanner", async () => {
    // A provider safety refusal: the planner "finishes" immediately without a tool.
    const llm = fakeLlm([
      finish,
      { ...finish, summary: "Sorry, I cannot do that." },
    ]);
    const report = await new AttackAgentService(
      llm,
      [mockTool([])],
      resolver,
    ).runScan(input);
    expect(report.scannersRun).toBe(0);
    expect(report.stoppedBecause).toBe("planner_declined");
    expect(
      (llm as unknown as { completeStructured: jest.Mock }).completeStructured,
    ).toHaveBeenCalledTimes(2);
  });

  it("does not crash the whole scan when a tool fails; reports scanner_failed", async () => {
    // e.g. Docker missing on the host: the tool throws every time it's picked.
    const llm = fakeLlm([useTool, useTool]);
    const report = await new AttackAgentService(
      llm,
      [failingTool("Docker is not available on this server")],
      resolver,
    ).runScan(input);
    expect(report.scannersRun).toBe(0);
    expect(report.stoppedBecause).toBe("scanner_failed");
    expect(report.summary).toContain("Docker is not available");
  });

  it("recovers when one tool fails but the planner then picks a working one", async () => {
    const working = mockTool([finding()]);
    const llm = fakeLlm([useTool, useTool, finish, triage(true)]);
    const agent = new AttackAgentService(llm, [working], resolver);
    let first = true;
    const original = working.run.bind(working);
    working.run = async (a, c) => {
      if (first) {
        first = false;
        throw new Error("transient failure");
      }
      return original(a, c);
    };
    const report = await agent.runScan(input);
    expect(report.scannersRun).toBe(1);
    expect(report.stoppedBecause).toBe("agent_finished");
  });

  it("runs the scan when a declining planner picks a tool after the firm re-prompt", async () => {
    const llm = fakeLlm([finish, useTool, finish, triage(true)]);
    const tool = mockTool([finding()]);
    const report = await new AttackAgentService(llm, [tool], resolver).runScan(
      input,
    );
    expect(tool.calls).toHaveLength(1);
    expect(report.scannersRun).toBe(1);
    expect(report.stoppedBecause).toBe("agent_finished");
  });

  it("honours the kill switch before any tool runs", async () => {
    const llm = fakeLlm([]);
    const tool = mockTool([finding()]);
    const report = await new AttackAgentService(llm, [tool], resolver).runScan({
      ...input,
      killSwitch: { aborted: () => true },
    });
    expect(report.stoppedBecause).toBe("killed");
    expect(tool.calls).toHaveLength(0);
    expect(
      (llm as unknown as { completeStructured: jest.Mock }).completeStructured,
    ).not.toHaveBeenCalled();
  });

  it("refuses a target that resolves to an internal address", async () => {
    const llm = fakeLlm([]);
    const internal: Resolver = async () => ["169.254.169.254"];
    await expect(
      new AttackAgentService(llm, [mockTool([])], internal).runScan(input),
    ).rejects.toThrow();
  });
});
