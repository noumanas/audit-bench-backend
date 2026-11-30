import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LlmService } from '../llm/llm.service';
import { QuotaService } from '../quota/quota.service';
import { PipelineService } from './pipeline.service';
import { withdrawnJson } from './cache.service';
import { detectLanguage } from '../common/language';
import { CreateAuditDto } from './dto/create-audit.dto';
import { Prisma } from '@prisma/client';
import { WorkspaceActor, workspaceWhere, canViewResource } from '../common/workspace-scope';
import { FindingStatus, FindingStatuses, FINDING_STATUSES } from '../common/finding.schema';

@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly quota: QuotaService,
    private readonly pipeline: PipelineService,
  ) {}

  async runAudit(actor: WorkspaceActor, dto: CreateAuditDto) {
    const filename = dto.filename?.trim() || 'untitled';
    const language = detectLanguage(filename);
    const providerName = this.llm.resolveProvider(dto.provider);

    // Stage 1 (local, free) always runs; the LLM is only ever called if
    // Stage 1 flags something — and quota is only ever checked right
    // before that call, not for every request.
    const { result, fromCache, usage } = await this.pipeline.run(
      { filename, language, code: dto.code, provider: providerName, focusAreas: dto.focusAreas },
      { beforeAiCall: () => this.quota.assertCanRunAudit(actor.id) },
    );

    const data = {
      userId: actor.id,
      // Stamped at creation time so teammates can see this audit too (see
      // workspace-scope.ts) — null outside any organization.
      organizationId: actor.organizationId,
      filename,
      language,
      provider: providerName,
      verdict: result.verdict,
      summary: result.summary,
      findings: result.findings as unknown as Prisma.InputJsonValue,
      stage1: result.stage1 as unknown as Prisma.InputJsonValue,
      withdrawn: withdrawnJson(result.withdrawn),
      aiInvoked: result.aiInvoked,
      fromCache,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      codeSize: dto.code.length,
    };

    const consumesQuota = !fromCache && result.aiInvoked;
    if (!consumesQuota) {
      return this.prisma.audit.create({ data });
    }

    // Re-check quota atomically with the insert — the fail-fast check inside
    // the pipeline only protects against wasting an LLM call; this closes
    // the race where concurrent requests could all pass that stale check
    // and all insert.
    return this.quota.withQuotaCheck(
      (db) => this.quota.assertCanRunAudit(actor.id, db),
      (db) => db.audit.create({ data }),
    );
  }

  async findOne(actor: WorkspaceActor, id: string) {
    const audit = await this.prisma.audit.findUnique({ where: { id } });
    if (!audit || !canViewResource(actor, audit)) throw new NotFoundException(`Audit ${id} not found`);
    return audit;
  }

  async findRecent(actor: WorkspaceActor, limit = 20) {
    return this.prisma.audit.findMany({
      where: workspaceWhere(actor),
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  async setFindingStatus(actor: WorkspaceActor, auditId: string, findingIndex: number, status: FindingStatus) {
    if (!FINDING_STATUSES.includes(status)) {
      throw new BadRequestException(`status must be one of: ${FINDING_STATUSES.join(', ')}`);
    }
    const audit = await this.prisma.audit.findUnique({ where: { id: auditId } });
    if (!audit || !canViewResource(actor, audit)) throw new NotFoundException(`Audit ${auditId} not found`);

    const findings = audit.findings as unknown as unknown[];
    if (findingIndex < 0 || findingIndex >= findings.length) {
      throw new BadRequestException(`No finding at index ${findingIndex}`);
    }

    const statuses = { ...((audit.findingStatuses as FindingStatuses | null) ?? {}) };
    if (status === 'open') delete statuses[findingIndex];
    else statuses[findingIndex] = status;

    return this.prisma.audit.update({
      where: { id: auditId },
      data: { findingStatuses: statuses as unknown as Prisma.InputJsonValue },
    });
  }
}
