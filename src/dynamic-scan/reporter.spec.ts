import { ConfirmedFinding, ScanReport } from "./attack-agent.types";
import { MappedFinding } from "./mapper/finding-mapper";
import { RouteEntry } from "./mapper/route-table";
import {
  DYNAMIC_CHECK_NAME,
  buildScanComment,
  scanCheck,
  scanCheckConclusion,
} from "./reporter";

const report = (over: Partial<ScanReport> = {}): ScanReport => ({
  target: "https://staging.acme.io",
  provider: "local",
  steps: 3,
  requestsMade: 10,
  stoppedBecause: "agent_finished",
  summary: "s",
  candidateCount: 4,
  scannersRun: 1,
  findings: [],
  triageIncomplete: false,
  inputTokens: 1,
  outputTokens: 1,
  ...over,
});

const route = (over: Partial<RouteEntry> = {}): RouteEntry => ({
  method: "GET",
  pattern: "/api/orders/:id",
  file: "src/orders.controller.ts",
  line: 12,
  framework: "nest",
  ...over,
});

const mapped = (
  over: Partial<MappedFinding<ConfirmedFinding>> = {},
): MappedFinding<ConfirmedFinding> => ({
  finding: {
    tool: "nuclei",
    title: "SQL Injection",
    severity: "critical",
    url: "https://staging.acme.io/api/orders/42",
    method: "GET",
    evidence: "error-based payload returned a DB error",
    rationale: "The error message leaks SQL state.",
  },
  route: route(),
  confidence: "exact",
  inChangedFile: true,
  introducedByPr: true,
  ...over,
});

describe("scanCheckConclusion", () => {
  it("fails on a confirmed critical", () => {
    expect(scanCheckConclusion(report(), [mapped()])).toBe("failure");
  });
  it("is neutral for non-critical findings", () => {
    expect(
      scanCheckConclusion(report(), [
        mapped({ finding: { ...mapped().finding, severity: "high" } }),
      ]),
    ).toBe("neutral");
  });
  it("passes a clean, finished scan", () => {
    expect(scanCheckConclusion(report(), [])).toBe("success");
  });
  it("is neutral (never failure) when a scan stopped early with nothing found", () => {
    expect(
      scanCheckConclusion(report({ stoppedBecause: "budget_exceeded" }), []),
    ).toBe("neutral");
  });
  it("does not fail on an UNVERIFIED (untriaged) critical", () => {
    const untriaged = mapped({
      finding: { ...mapped().finding, triaged: false },
    });
    expect(
      scanCheckConclusion(report({ triageIncomplete: true }), [untriaged]),
    ).toBe("neutral");
  });
  it("is neutral when triage was incomplete even with no findings", () => {
    expect(scanCheckConclusion(report({ triageIncomplete: true }), [])).toBe(
      "neutral",
    );
  });
  it("never passes a scan where no scanner ran", () => {
    expect(scanCheckConclusion(report({ scannersRun: 0 }), [])).toBe("neutral");
  });
});

describe("scanCheck", () => {
  it("names the dynamic check and carries the head sha", () => {
    const check = scanCheck(report(), [mapped()], "sha123");
    expect(check.name).toBe(DYNAMIC_CHECK_NAME);
    expect(check.conclusion).toBe("failure");
    expect(check.headSha).toBe("sha123");
    expect(check.output.summary).toContain("introduced by this PR");
  });
});

describe("buildScanComment", () => {
  it("leads with PR-introduced findings and shows location, exploit and evidence", () => {
    const preexisting = mapped({
      finding: {
        ...mapped().finding,
        title: "Open redirect",
        severity: "high",
      },
      introducedByPr: false,
    });
    const comment = buildScanComment(report(), [preexisting, mapped()]);
    expect(comment).toContain("2 issues");
    expect(comment).toContain("1 introduced by this PR");
    // The PR-introduced critical should appear before the pre-existing high.
    expect(comment.indexOf("SQL Injection")).toBeLessThan(
      comment.indexOf("Open redirect"),
    );
    expect(comment).toContain("src/orders.controller.ts:12");
    expect(comment).toContain("changed in this PR");
    expect(comment).toContain("`GET https://staging.acme.io/api/orders/42`");
    expect(comment).toContain("error-based payload");
  });

  it("says so cleanly when nothing was found", () => {
    expect(buildScanComment(report(), [])).toContain("no exploitable issues");
  });

  it('lists untriaged findings under a "Could not be verified" section, not as confirmed', () => {
    const untriaged = mapped({
      finding: {
        ...mapped().finding,
        triaged: false,
        rationale: "Not verified — scan stopped.",
      },
    });
    const comment = buildScanComment(report({ triageIncomplete: true }), [
      untriaged,
    ]);
    expect(comment).toContain("Could not be verified");
    expect(comment).not.toContain("Why it's real");
  });

  it('explains a planner refusal instead of calling it a clean "no issues"', () => {
    const comment = buildScanComment(
      report({
        stoppedBecause: "planner_declined",
        scannersRun: 0,
        findings: [],
      }),
      [],
    );
    expect(comment).toContain("declined to run any scanner");
    expect(comment).not.toContain("no exploitable issues");
  });

  it('explains a scanner_failed (e.g. no Docker) run instead of a clean "no issues"', () => {
    const comment = buildScanComment(
      report({
        stoppedBecause: "scanner_failed",
        scannersRun: 0,
        findings: [],
        summary: "No scanner could run. Last error: Docker is not available.",
      }),
      [],
    );
    expect(comment).toContain("could not run its scanner");
    expect(comment).not.toContain("no exploitable issues");
  });

  it("notes when a scan did not finish", () => {
    const comment = buildScanComment(
      report({ stoppedBecause: "killed", findings: [] }),
      [],
    );
    expect(comment).toContain("killed");
  });
});
