import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { DoraService } from './dora.service';
import { QuotaService } from '../quota/quota.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequestUser } from '../auth/types';

function parseWindowDays(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(180, Math.max(1, parsed));
}

@Controller('analytics')
@UseGuards(JwtAuthGuard)
export class AnalyticsController {
  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly doraService: DoraService,
    private readonly quota: QuotaService,
  ) {}

  @Get('overview')
  overview(@CurrentUser() user: RequestUser, @Query('days') days?: string, @Query('repo') repo?: string) {
    return this.analyticsService.overview(user, parseWindowDays(days, 30), repo || undefined);
  }

  @Get('trend')
  trend(@CurrentUser() user: RequestUser, @Query('days') days?: string, @Query('repo') repo?: string) {
    return this.analyticsService.trend(user, parseWindowDays(days, 30), repo || undefined);
  }

  /** Findings across scans and PR reviews: ?scope=security for the Security page, all for Bugs caught. */
  @Get('findings')
  findings(
    @CurrentUser() user: RequestUser,
    @Query('days') days?: string,
    @Query('repo') repo?: string,
    @Query('scope') scope?: string,
  ) {
    return this.analyticsService.findings(user, parseWindowDays(days, 30), scope === 'all' ? 'all' : 'security', repo || undefined);
  }

  /** Pull request review analytics with the previous window for comparison (Analytics → PR reviews). */
  @Get('pr-reviews')
  prReviews(@CurrentUser() user: RequestUser, @Query('days') days?: string, @Query('repo') repo?: string) {
    return this.analyticsService.prReviews(user, parseWindowDays(days, 30), repo || undefined);
  }

  @Get('repos')
  repos(@CurrentUser() user: RequestUser) {
    return this.analyticsService.repos(user);
  }

  /** GitHub repositories DORA metrics can be shown for. */
  @Get('dora/repos')
  async doraRepos(@CurrentUser() user: RequestUser) {
    await this.quota.assertTeamInsights(user.id, user.role);
    return this.doraService.repos(user);
  }

  /** Deployment frequency, lead time, change failure rate and time to restore for one GitHub repository. */
  @Get('dora')
  async dora(@CurrentUser() user: RequestUser, @Query('repo') repo?: string, @Query('days') days?: string) {
    await this.quota.assertTeamInsights(user.id, user.role);
    return this.doraService.metrics(user, repo ?? '', parseWindowDays(days, 30));
  }
}
