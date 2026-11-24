import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequestUser } from '../auth/types';
import { ComplianceService } from './compliance.service';
import { Framework } from './control-map';
import { QuotaService } from '../quota/quota.service';

const FRAMEWORKS: Framework[] = ['soc2', 'iso27001'];

@Controller('compliance')
@UseGuards(JwtAuthGuard)
export class ComplianceController {
  constructor(
    private readonly compliance: ComplianceService,
    private readonly quota: QuotaService,
  ) {}

  /** Findings and review activity mapped to SOC 2 or ISO 27001 controls, as audit evidence. */
  @Get('report')
  async report(@CurrentUser() user: RequestUser, @Query('framework') framework?: string, @Query('days') days?: string) {
    await this.quota.assertTeamInsights(user.id, user.role);
    const fw = (framework ?? 'soc2') as Framework;
    if (!FRAMEWORKS.includes(fw)) throw new BadRequestException('framework must be soc2 or iso27001');
    const parsed = Number.parseInt(days ?? '', 10);
    const windowDays = Number.isFinite(parsed) ? Math.min(365, Math.max(1, parsed)) : 90;
    return this.compliance.report(user, fw, windowDays);
  }
}
