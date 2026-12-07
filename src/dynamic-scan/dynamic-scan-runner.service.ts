import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestUser } from '../auth/types';
import { ScanTargetService } from './scan-target.service';
import { DynamicScanOrchestrator, OrchestratorInput } from './dynamic-scan-orchestrator.service';

export interface StartRunInput {
  targetId: string;
  objective?: string;
  provider?: string;
}

/**
 * The manual-trigger MVP (Phase 1 in the plan): an owner starts a scan against
 * a target they verified, and the result is recorded. It does NOT post to any
 * PR and is NOT wired to a webhook — triggering is explicit and human, and
 * stays dark unless DYNAMIC_SCAN_ENABLED=true. The rendered comment and check
 * are stored on the run, ready for the posting layer when that's wired.
 *
 * The scan runs in-process, fire-and-forget (like repository scans), so the
 * trigger returns at once and the client polls the run. A production queue
 * (BullMQ) and a stuck-run sweep are the remaining infra.
 */
@Injectable()
export class DynamicScanRunnerService {
  private readonly logger = new Logger(DynamicScanRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: DynamicScanOrchestrator,
    private readonly scanTargets: ScanTargetService,
  ) {}

  private assertEnabled(): void {
    if (process.env.DYNAMIC_SCAN_ENABLED !== 'true') {
      throw new ForbiddenException('Dynamic scanning is disabled on this server.');
    }
  }

  /** Most scans one workspace may have running at once — each one spends paid model calls. */
  private get maxConcurrent(): number {
    return Math.max(1, Number(process.env.DYNAMIC_SCAN_MAX_CONCURRENT) || 2);
  }

  /** Most scans one workspace may start per rolling 24h. */
  private get maxPerDay(): number {
    return Math.max(1, Number(process.env.DYNAMIC_SCAN_MAX_PER_DAY) || 25);
  }

  private scope(actor: RequestUser): Prisma.DynamicScanRunWhereInput {
    return actor.organizationId
      ? { OR: [{ organizationId: actor.organizationId }, { createdById: actor.id, organizationId: null }] }
      : { createdById: actor.id, organizationId: null };
  }

  /** Starts a scan and returns its id immediately; the work runs in the background. */
  async startRun(actor: RequestUser, input: StartRunInput): Promise<{ id: string; status: string }> {
    this.assertEnabled();
    const target = await this.scanTargets.getOwned(actor, input.targetId); // scoped; throws if not theirs
    if (target.status !== 'verified') {
      throw new ForbiddenException('Verify ownership of this target before scanning it.');
    }

    // Cap concurrent and daily scans per workspace so a user can't pile up paid,
    // overlapping scanners. The count + create run in one serializable
    // transaction, so parallel starts can't all read the same count and slip
    // past the cap — Postgres aborts the losing transaction instead.
    const scope = this.scope(actor);
    let run: { id: string; status: string };
    try {
      run = await this.prisma.$transaction(
        async (tx) => {
          const [running, today] = await Promise.all([
            tx.dynamicScanRun.count({ where: { ...scope, status: 'running' } }),
            tx.dynamicScanRun.count({ where: { ...scope, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } }),
          ]);
          if (running >= this.maxConcurrent) {
            throw new ForbiddenException(`A scan is already running (limit ${this.maxConcurrent}). Wait for it to finish.`);
          }
          if (today >= this.maxPerDay) {
            throw new ForbiddenException(`Daily scan limit reached (${this.maxPerDay}). Try again tomorrow.`);
          }
          return tx.dynamicScanRun.create({
            data: {
              createdById: actor.id,
              organizationId: actor.organizationId,
              targetId: target.id,
              targetHostname: target.hostname,
              objective: input.objective,
              provider: input.provider,
              status: 'running',
            },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (err) {
      if (err instanceof ForbiddenException) throw err;
      // A serialization conflict (two starts at once) means the cap was hit; tell the user to retry.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
        throw new ForbiddenException('Another scan is starting right now — please try again in a moment.');
      }
      throw err;
    }

    // Fire-and-forget: the HTTP call returns now; the client polls getRun(id).
    void this.processRun(run.id, actor, input).catch((err) =>
      this.logger.error(`Dynamic scan run ${run.id} crashed: ${(err as Error).message}`),
    );
    return { id: run.id, status: run.status };
  }

  /** Runs the orchestrator (gate → agent → map → render) and records the result. Public so a worker/test can await it. */
  async processRun(runId: string, actor: RequestUser, input: Omit<OrchestratorInput, 'targetId'> & { targetId: string }) {
    try {
      const { report, mapped, comment, check } = await this.orchestrator.run(actor, input);
      await this.prisma.dynamicScanRun.update({
        where: { id: runId },
        data: {
          status: 'completed',
          stoppedBecause: report.stoppedBecause,
          provider: report.provider,
          summary: report.summary,
          candidateCount: report.candidateCount,
          findings: mapped as unknown as Prisma.InputJsonValue,
          comment,
          checkConclusion: check.conclusion,
          inputTokens: report.inputTokens,
          outputTokens: report.outputTokens,
          completedAt: new Date(),
        },
      });
    } catch (err) {
      await this.prisma.dynamicScanRun.update({
        where: { id: runId },
        data: { status: 'failed', error: (err as Error).message.slice(0, 2000), completedAt: new Date() },
      });
    }
  }

  async listRuns(actor: RequestUser) {
    return this.prisma.dynamicScanRun.findMany({
      where: this.scope(actor),
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        targetHostname: true,
        status: true,
        checkConclusion: true,
        candidateCount: true,
        summary: true,
        createdAt: true,
        completedAt: true,
      },
    });
  }

  async getRun(actor: RequestUser, id: string) {
    const run = await this.prisma.dynamicScanRun.findFirst({ where: { id, ...this.scope(actor) } });
    if (!run) throw new NotFoundException('Scan run not found');
    return run;
  }
}
