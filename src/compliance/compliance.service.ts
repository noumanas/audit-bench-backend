import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceActor, workspaceWhere } from '../common/workspace-scope';
import { buildComplianceReport, ComplianceReport, ReviewRecord } from './compliance-report';
import { Framework } from './control-map';

/** Same cap as analytics: every finding is read into memory, so a busy workspace's window is bounded. */
const MAX_PER_KIND = 1000;

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

@Injectable()
export class ComplianceService {
  constructor(private readonly prisma: PrismaService) {}

  async report(actor: WorkspaceActor, framework: Framework, windowDays: number): Promise<ComplianceReport> {
    const scope = workspaceWhere(actor);
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
    const [audits, scans] = await Promise.all([
      this.prisma.audit.findMany({
        where: { ...scope, createdAt: { gte: since } },
        select: { id: true, filename: true, verdict: true, findings: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: MAX_PER_KIND,
      }),
      this.prisma.scanJob.findMany({
        where: { ...scope, createdAt: { gte: since }, status: 'completed' },
        select: {
          id: true,
          sourceName: true,
          sourceType: true,
          verdict: true,
          createdAt: true,
          secrets: true,
          dependencyVulnerabilities: true,
          files: { select: { path: true, findings: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: MAX_PER_KIND,
      }),
    ]);

    const records: ReviewRecord[] = [
      ...audits.map((a) => ({
        id: a.id,
        kind: 'audit' as const,
        label: a.filename,
        sourceType: null,
        verdict: a.verdict,
        createdAt: a.createdAt,
        findings: arr<ReviewRecord['findings'][number]>(a.findings).map((f) => ({ ...f, path: a.filename })),
        secrets: [],
        dependencyVulnerabilities: null,
      })),
      ...scans.map((s) => ({
        id: s.id,
        kind: 'scan' as const,
        label: s.sourceName,
        sourceType: s.sourceType,
        verdict: s.verdict,
        createdAt: s.createdAt,
        findings: s.files.flatMap((file) =>
          arr<ReviewRecord['findings'][number]>(file.findings)
            .filter(Boolean)
            .map((f) => ({ ...f, path: file.path })),
        ),
        secrets: arr<ReviewRecord['secrets'][number]>(s.secrets),
        dependencyVulnerabilities: Array.isArray(s.dependencyVulnerabilities)
          ? (s.dependencyVulnerabilities as ReviewRecord['dependencyVulnerabilities'])
          : null,
      })),
    ];
    return buildComplianceReport({ framework, windowDays, records });
  }
}
