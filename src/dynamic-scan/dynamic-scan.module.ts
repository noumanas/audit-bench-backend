import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { PrismaModule } from '../prisma/prisma.module';
import { AttackAgentService } from './attack-agent.service';
import { ScanTargetService } from './scan-target.service';
import { DynamicScanService } from './dynamic-scan.service';
import { DynamicScanOrchestrator } from './dynamic-scan-orchestrator.service';
import { DynamicScanRunnerService } from './dynamic-scan-runner.service';
import { ScanTargetController } from './scan-target.controller';
import { DynamicScanRunController } from './dynamic-scan-run.controller';
import { NucleiTool } from './tools/nuclei.tool';
import { ATTACK_TOOLS } from './tool-belt';

/**
 * The autonomous dynamic-scan layer (see docs/dynamic-scan.md).
 *
 *  - ScanTargetService: the ownership gate (DNS TXT challenge + re-check).
 *  - AttackAgentService: the LLM agent loop that drives the tool belt.
 *  - DynamicScanService: ties them together so no scan skips the gate.
 *
 * The tool belt is assembled under ATTACK_TOOLS so tools can be added without
 * touching the agent. Scanning stays dark until DYNAMIC_SCAN_ENABLED=true, and
 * only the gate's endpoints are exposed over HTTP — not a scan trigger.
 */
@Module({
  imports: [LlmModule, PrismaModule],
  controllers: [ScanTargetController, DynamicScanRunController],
  providers: [
    AttackAgentService,
    ScanTargetService,
    DynamicScanService,
    DynamicScanOrchestrator,
    DynamicScanRunnerService,
    NucleiTool,
    { provide: ATTACK_TOOLS, useFactory: (nuclei: NucleiTool) => [nuclei], inject: [NucleiTool] },
  ],
  exports: [AttackAgentService, ScanTargetService, DynamicScanService, DynamicScanOrchestrator, DynamicScanRunnerService],
})
export class DynamicScanModule {}
