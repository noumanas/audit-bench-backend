import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequestUser } from '../auth/types';
import { DynamicScanRunnerService } from './dynamic-scan-runner.service';
import { TriggerScanDto } from './dto/trigger-scan.dto';

/**
 * The manual scan trigger and the run log. POST starts a scan against a
 * verified target the caller owns; it's dark unless DYNAMIC_SCAN_ENABLED, runs
 * in the background, and records the result (it does NOT post to any PR). The
 * only way a scan starts is an explicit call here — there is no webhook yet.
 */
@Controller('dynamic-scan/runs')
@UseGuards(JwtAuthGuard)
export class DynamicScanRunController {
  constructor(private readonly runner: DynamicScanRunnerService) {}

  @Post()
  start(@CurrentUser() user: RequestUser, @Body() dto: TriggerScanDto) {
    return this.runner.startRun(user, dto);
  }

  @Get()
  list(@CurrentUser() user: RequestUser) {
    return this.runner.listRuns(user);
  }

  @Get(':id')
  get(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.runner.getRun(user, id);
  }
}
