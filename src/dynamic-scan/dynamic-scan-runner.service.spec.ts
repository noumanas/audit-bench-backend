import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DynamicScanRunnerService } from './dynamic-scan-runner.service';
import { DynamicScanOrchestrator } from './dynamic-scan-orchestrator.service';
import { ScanTargetService } from './scan-target.service';
import { RequestUser } from '../auth/types';

const actor: RequestUser = { id: 'u1', email: 'a@x.io', role: 'user', organizationId: null };

function fakePrisma() {
  const rows: any[] = [];
  let seq = 0;
  const db: any = {
    rows,
    // Runs the callback with the same fake (admission uses a serializable transaction).
    $transaction: (fn: any) => fn(db),
    dynamicScanRun: {
      create: async ({ data }: any) => {
        const row = { id: `r${++seq}`, createdAt: new Date(), ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      },
      findMany: async () => rows,
      findFirst: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      count: async ({ where }: any) =>
        rows.filter((r) => {
          if (where.status && r.status !== where.status) return false;
          if (where.createdAt?.gte && !(r.createdAt >= where.createdAt.gte)) return false;
          return true;
        }).length,
    },
  };
  return db;
}

const orchestrated = {
  report: {
    target: 'https://staging.acme.io',
    provider: 'local',
    steps: 2,
    requestsMade: 3,
    stoppedBecause: 'agent_finished' as const,
    summary: 'done',
    candidateCount: 2,
    scannersRun: 1,
    findings: [],
    triageIncomplete: false,
    inputTokens: 9,
    outputTokens: 4,
  },
  mapped: [],
  comment: 'the comment',
  check: { name: 'Audit Bench Ai · Dynamic', conclusion: 'success' as const, output: { title: 't', summary: 's' } },
};

function setup(overrides: { targetStatus?: string; orchestrate?: () => Promise<unknown> } = {}) {
  const prisma = fakePrisma();
  const orchestrator = {
    run: jest.fn(overrides.orchestrate ?? (async () => orchestrated)),
  } as unknown as DynamicScanOrchestrator;
  const scanTargets = {
    getOwned: jest.fn(async (_a: RequestUser, id: string) => ({
      id,
      hostname: 'staging.acme.io',
      status: overrides.targetStatus ?? 'verified',
    })),
  } as unknown as ScanTargetService;
  return { svc: new DynamicScanRunnerService(prisma as never, orchestrator, scanTargets), prisma, orchestrator };
}

describe('DynamicScanRunnerService', () => {
  const OLD = process.env;
  beforeEach(() => {
    process.env = { ...OLD, DYNAMIC_SCAN_ENABLED: 'true' };
  });
  afterEach(() => {
    process.env = OLD;
  });

  it('refuses to start when dynamic scanning is disabled', async () => {
    process.env.DYNAMIC_SCAN_ENABLED = 'false';
    const { svc } = setup();
    await expect(svc.startRun(actor, { targetId: 't1' })).rejects.toThrow(ForbiddenException);
  });

  it('refuses to scan an unverified target', async () => {
    const { svc } = setup({ targetStatus: 'pending' });
    await expect(svc.startRun(actor, { targetId: 't1' })).rejects.toThrow(/Verify ownership/);
  });

  it('creates a running row and returns its id', async () => {
    // Orchestrator hangs, so the background run can't complete the row before we check it.
    const { svc, prisma } = setup({ orchestrate: () => new Promise(() => undefined) });
    const res = await svc.startRun(actor, { targetId: 't1', objective: 'orders' });
    expect(res.status).toBe('running');
    const row = prisma.rows.find((r) => r.id === res.id);
    expect(row).toMatchObject({ targetHostname: 'staging.acme.io', objective: 'orders', status: 'running' });
  });

  it('records a completed run with the rendered comment and check verdict', async () => {
    const { svc, prisma } = setup();
    const { id } = await svc.startRun(actor, { targetId: 't1' });
    await svc.processRun(id, actor, { targetId: 't1' });
    const row = prisma.rows.find((r) => r.id === id);
    expect(row).toMatchObject({
      status: 'completed',
      comment: 'the comment',
      checkConclusion: 'success',
      candidateCount: 2,
      inputTokens: 9,
    });
    expect(row.completedAt).toBeInstanceOf(Date);
  });

  it('marks the run failed when the gate or scan throws', async () => {
    const { svc, prisma } = setup({
      orchestrate: async () => {
        throw new ForbiddenException('Ownership of this host could no longer be confirmed.');
      },
    });
    const { id } = await svc.startRun(actor, { targetId: 't1' });
    await svc.processRun(id, actor, { targetId: 't1' });
    const row = prisma.rows.find((r) => r.id === id);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('no longer be confirmed');
  });

  it('refuses to start a scan when one is already running for the workspace', async () => {
    const { svc, prisma } = setup({ orchestrate: () => new Promise(() => undefined) });
    process.env.DYNAMIC_SCAN_MAX_CONCURRENT = '1';
    prisma.rows.push({ id: 'existing', status: 'running', createdById: 'u1', organizationId: null, createdAt: new Date() });
    await expect(svc.startRun(actor, { targetId: 't1' })).rejects.toThrow(/already running/);
    delete process.env.DYNAMIC_SCAN_MAX_CONCURRENT;
  });

  it('scopes get to the caller', async () => {
    const { svc } = setup();
    await expect(svc.getRun(actor, 'missing')).rejects.toThrow(NotFoundException);
  });
});
