import { Injectable } from '@nestjs/common';
import { RequestUser } from '../auth/types';
import { ScanTargetService } from './scan-target.service';
import { AttackAgentService, RunScanInput } from './attack-agent.service';
import { ScanReport } from './attack-agent.types';

/**
 * The entry point for an actual scan. It exists so no scan can skip the gate:
 * the target always comes from ScanTargetService.verifiedTargetForScan (which
 * re-checks ownership now), never from a caller-supplied host. The future
 * queue/orchestrator calls this rather than AttackAgentService directly.
 */
@Injectable()
export class DynamicScanService {
  constructor(
    private readonly scanTargets: ScanTargetService,
    private readonly agent: AttackAgentService,
  ) {}

  async runVerifiedScan(
    actor: RequestUser,
    input: { targetId: string } & Omit<RunScanInput, 'target'>,
  ): Promise<ScanReport> {
    const { targetId, ...rest } = input;
    const target = await this.scanTargets.verifiedTargetForScan(actor, targetId);
    return this.agent.runScan({ ...rest, target });
  }
}
