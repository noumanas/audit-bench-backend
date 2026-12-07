import { DynamicScanService } from './dynamic-scan.service';
import { DynamicScanOrchestrator } from './dynamic-scan-orchestrator.service';
import { ConfirmedFinding, ScanReport } from './attack-agent.types';
import { RequestUser } from '../auth/types';
import { SourceFile } from './mapper/route-extractors';

const actor: RequestUser = { id: 'u1', email: 'a@x.io', role: 'user', organizationId: null };

const finding: ConfirmedFinding = {
  tool: 'nuclei',
  title: 'SQL Injection',
  severity: 'critical',
  url: 'https://staging.acme.io/api/orders/42',
  method: 'GET',
  evidence: 'db error',
  rationale: 'leaks SQL state',
};

const report: ScanReport = {
  target: 'https://staging.acme.io',
  provider: 'local',
  steps: 2,
  requestsMade: 5,
  stoppedBecause: 'agent_finished',
  summary: 'done',
  candidateCount: 3,
  scannersRun: 1,
  findings: [finding],
  triageIncomplete: false,
  inputTokens: 10,
  outputTokens: 5,
};

const repoFiles: SourceFile[] = [
  {
    path: 'src/orders.controller.ts',
    content: ["@Controller('api/orders')", 'class C {', '  @Get(":id")', '  findOne() {}', '}'].join('\n'),
  },
];

function orchestrator(reportToReturn = report) {
  const runVerifiedScan = jest.fn().mockResolvedValue(reportToReturn);
  const dynamicScan = { runVerifiedScan } as unknown as DynamicScanService;
  return { svc: new DynamicScanOrchestrator(dynamicScan), runVerifiedScan };
}

describe('DynamicScanOrchestrator', () => {
  it('runs through the gate, maps findings to code, and renders the comment + check', async () => {
    const { svc, runVerifiedScan } = orchestrator();
    const result = await svc.run(actor, {
      targetId: 't1',
      repoFiles,
      changedFiles: [{ path: 'src/orders.controller.ts', ranges: [{ start: 1, end: 5 }] }],
      headSha: 'sha9',
    });

    // The gate path is used (targetId forwarded), never a raw host.
    expect(runVerifiedScan).toHaveBeenCalledWith(actor, expect.objectContaining({ targetId: 't1' }));

    expect(result.mapped[0].route).toMatchObject({ file: 'src/orders.controller.ts', line: 3 });
    expect(result.mapped[0].introducedByPr).toBe(true);
    expect(result.check.conclusion).toBe('failure');
    expect(result.check.headSha).toBe('sha9');
    expect(result.comment).toContain('src/orders.controller.ts:3');
    expect(result.comment).toContain('introduced by this PR');
  });

  it('still produces a report when no repo snapshot is given (no mapping)', async () => {
    const { svc } = orchestrator();
    const result = await svc.run(actor, { targetId: 't1' });
    expect(result.mapped[0].route).toBeNull();
    expect(result.mapped[0].confidence).toBe('none');
    expect(result.check.conclusion).toBe('failure'); // still blocks on the confirmed critical
  });

  it('passes a clean scan', async () => {
    const { svc } = orchestrator({ ...report, findings: [], candidateCount: 0 });
    const result = await svc.run(actor, { targetId: 't1', repoFiles });
    expect(result.check.conclusion).toBe('success');
    expect(result.comment).toContain('no exploitable issues');
  });
});
