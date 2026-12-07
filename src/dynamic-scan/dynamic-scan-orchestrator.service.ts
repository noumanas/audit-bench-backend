import { Injectable } from '@nestjs/common';
import { RequestUser } from '../auth/types';
import { DynamicScanService } from './dynamic-scan.service';
import { ConfirmedFinding, ScanReport } from './attack-agent.types';
import { RunScanInput } from './attack-agent.service';
import { ChangedFile, MappedFinding, mapFindings } from './mapper/finding-mapper';
import { SourceFile } from './mapper/route-extractors';
import { ScanCheck, buildScanComment, scanCheck } from './reporter';

export interface OrchestratorInput extends Omit<RunScanInput, 'target'> {
  targetId: string;
  /** Repo snapshot at the scanned commit, for mapping findings to handlers. */
  repoFiles?: SourceFile[];
  /** The PR/MR's changed files, to mark which findings this change introduced. */
  changedFiles?: ChangedFile[];
  /** Head commit, for the GitHub Check. */
  headSha?: string;
}

export interface OrchestratedScan {
  report: ScanReport;
  mapped: MappedFinding<ConfirmedFinding>[];
  /** Ready-to-post PR/MR comment (Markdown). */
  comment: string;
  /** Ready-to-post GitHub Check result. */
  check: ScanCheck;
}

const unmapped = (findings: ConfirmedFinding[]): MappedFinding<ConfirmedFinding>[] =>
  findings.map((finding) => ({ finding, route: null, confidence: 'none', inChangedFile: false, introducedByPr: false }));

/**
 * Runs a dynamic scan end to end and produces what the PR surface needs:
 * gate → agent → map findings to code → render the comment and the check. It's
 * the single composition point a queue worker (or a webhook) calls; it doesn't
 * post anything itself or own a queue, so it stays testable and the posting
 * stays with the existing PR-feedback layer.
 */
@Injectable()
export class DynamicScanOrchestrator {
  constructor(private readonly dynamicScan: DynamicScanService) {}

  async run(actor: RequestUser, input: OrchestratorInput): Promise<OrchestratedScan> {
    const { targetId, repoFiles, changedFiles, headSha, ...scanInput } = input;

    // runVerifiedScan re-checks ownership before anything is attacked.
    const report = await this.dynamicScan.runVerifiedScan(actor, { targetId, ...scanInput });

    const mapped = repoFiles ? mapFindings(report.findings, repoFiles, changedFiles) : unmapped(report.findings);

    return {
      report,
      mapped,
      comment: buildScanComment(report, mapped),
      check: scanCheck(report, mapped, headSha),
    };
  }
}
