import { ConfirmedFinding, ScanReport } from "./attack-agent.types";
import { MappedFinding, describeLocation } from "./mapper/finding-mapper";

/**
 * Renders a scan into what the customer sees: a PR comment and a GitHub Check.
 * It's a separate check from the static review ("Audit Bench Ai · Dynamic"), so
 * both can be required side by side. The comment leads with what this PR
 * introduced — the differentiator — and shows the proof, not just a warning.
 */

/** The dynamic scan's own check name. Branch protection matches it, so keep it stable. */
export const DYNAMIC_CHECK_NAME = "Audit Bench Ai · Dynamic";

export type CheckConclusion = "success" | "neutral" | "failure";

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};
const SEVERITY_ICON: Record<string, string> = {
  critical: "🔴",
  high: "🟠",
  medium: "🟡",
  low: "🔵",
  info: "💡",
};

/** PR-introduced first, then by severity — the order a reviewer should read them. */
function ordered(
  mapped: MappedFinding<ConfirmedFinding>[],
): MappedFinding<ConfirmedFinding>[] {
  return [...mapped].sort((a, b) => {
    if (a.introducedByPr !== b.introducedByPr) return a.introducedByPr ? -1 : 1;
    return (
      (SEVERITY_RANK[a.finding.severity] ?? 9) -
      (SEVERITY_RANK[b.finding.severity] ?? 9)
    );
  });
}

const isConfirmed = (m: MappedFinding<ConfirmedFinding>) =>
  m.finding.triaged !== false;

/**
 * The merge gate. Only a *triaged, confirmed* critical blocks — an unverified
 * candidate (triage failed or the scan was cut short) never fails the check on
 * its own. Other confirmed findings, any unverified ones, an incomplete triage
 * or an unfinished scan are neutral (shown, don't block). A clean, complete
 * scan passes.
 */
export function scanCheckConclusion(
  report: ScanReport,
  mapped: MappedFinding<ConfirmedFinding>[],
): CheckConclusion {
  // Never report "clean" if nothing actually scanned the target.
  if (report.scannersRun === 0) return "neutral";
  if (mapped.some((m) => isConfirmed(m) && m.finding.severity === "critical"))
    return "failure";
  const incomplete =
    report.triageIncomplete || report.stoppedBecause !== "agent_finished";
  if (mapped.length > 0 || incomplete) return "neutral";
  return "success";
}

export interface ScanCheck {
  name: string;
  conclusion: CheckConclusion;
  headSha?: string;
  output: { title: string; summary: string };
}

export function scanCheck(
  report: ScanReport,
  mapped: MappedFinding<ConfirmedFinding>[],
  headSha?: string,
): ScanCheck {
  const conclusion = scanCheckConclusion(report, mapped);
  const confirmed = mapped.filter(isConfirmed);
  const unverified = mapped.length - confirmed.length;
  const prIntroduced = confirmed.filter((m) => m.introducedByPr).length;
  const title =
    conclusion === "failure"
      ? "Confirmed exploit — fix before merging"
      : conclusion === "neutral"
        ? confirmed.length
          ? `${confirmed.length} confirmed finding${confirmed.length === 1 ? "" : "s"} worth a look`
          : unverified
            ? `${unverified} finding(s) couldn’t be verified`
            : "Scan didn’t finish"
        : "No exploitable issues found";
  const summary = [
    `Dynamic scan of ${report.target} (${report.provider}).`,
    `**Confirmed:** ${confirmed.length}${prIntroduced ? ` · **introduced by this PR:** ${prIntroduced}` : ""}` +
      (unverified ? ` · **unverified:** ${unverified}` : ""),
    report.triageIncomplete
      ? "_Triage was cut short — some findings are unverified._"
      : "",
    report.stoppedBecause !== "agent_finished"
      ? `_Scan ${report.stoppedBecause.replace(/_/g, " ")}._`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    name: DYNAMIC_CHECK_NAME,
    conclusion,
    headSha,
    output: { title, summary },
  };
}

/** The unified PR comment: confirmed exploits, each mapped to the line that caused it. */
export function buildScanComment(
  report: ScanReport,
  mapped: MappedFinding<ConfirmedFinding>[],
): string {
  const confirmed = mapped.filter(isConfirmed);
  const unverified = mapped.filter((m) => !isConfirmed(m));
  const lines: string[] = ["## 🛡️ Audit Bench Ai — dynamic scan", ""];

  if (confirmed.length === 0) {
    lines.push(
      report.stoppedBecause === "planner_declined"
        ? `The scan of \`${report.target}\` could not start: the planning model declined to run any scanner (a provider safety refusal). Configure an LLM provider/model that allows authorized security testing, then re-run.`
        : report.stoppedBecause === "scanner_failed"
          ? `The scan of \`${report.target}\` could not run its scanner: ${report.summary} This usually means the host has no Docker — dynamic scans need a worker with Docker, not Cloud Run. See docs/dynamic-scan.md.`
          : report.scannersRun === 0
            ? `No scanner ran against \`${report.target}\`, so nothing was tested. Re-run the scan.`
            : report.stoppedBecause === "agent_finished" &&
                !report.triageIncomplete
              ? `Attacked \`${report.target}\` and found **no exploitable issues** in scope. ✅`
              : `The scan of \`${report.target}\` **${report.stoppedBecause.replace(/_/g, " ")}** before finishing; nothing confirmed so far.`,
    );
  } else {
    const prIntroduced = confirmed.filter((m) => m.introducedByPr).length;
    lines.push(
      `Attacked \`${report.target}\` and confirmed **${confirmed.length} issue${confirmed.length === 1 ? "" : "s"}**` +
        (prIntroduced ? `, **${prIntroduced} introduced by this PR**.` : "."),
      "",
    );
    for (const m of ordered(confirmed)) lines.push(...findingBlock(m, true));
  }

  if (unverified.length > 0) {
    lines.push(
      "",
      `### ⚠️ Could not be verified (${unverified.length})`,
      "_Triage didn’t confirm these — the scan was cut short. They don’t block the merge; re-run to verify._",
      "",
    );
    for (const m of unverified) lines.push(...findingBlock(m, false));
  }

  lines.push(footer(report));
  return lines.join("\n");
}

function findingBlock(
  m: MappedFinding<ConfirmedFinding>,
  verified: boolean,
): string[] {
  const f = m.finding;
  const icon = SEVERITY_ICON[f.severity] ?? "•";
  const out = [
    `### ${icon} ${f.severity.toUpperCase()} — ${f.title}`,
    `- **Where:** ${describeLocation(m)}`,
  ];
  if (f.url)
    out.push(
      `- **Exploited:** \`${[f.method, f.url].filter(Boolean).join(" ")}\``,
    );
  if (f.rationale)
    out.push(`- **${verified ? "Why it's real" : "Note"}:** ${f.rationale}`);
  out.push(
    "",
    "<details><summary>Evidence</summary>",
    "",
    "```",
    truncate(f.evidence, 1500),
    "```",
    "</details>",
    "",
  );
  return out;
}

function footer(report: ScanReport): string {
  return [
    "---",
    `Confirmed exploits only — ${report.candidateCount} raw candidate${report.candidateCount === 1 ? "" : "s"} triaged, ` +
      `${report.steps} step${report.steps === 1 ? "" : "s"}. Scan ran against a staging target you verified.`,
  ].join("\n");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}
