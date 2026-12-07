import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequestUser } from '../auth/types';
import { ScanTargetService } from './scan-target.service';
import { RequestVerificationDto } from './dto/request-verification.dto';

/**
 * The ownership gate's API. These endpoints only read DNS and manage records;
 * none of them starts a scan (see DynamicScanRunController for the trigger).
 */
@Controller('dynamic-scan/targets')
@UseGuards(JwtAuthGuard)
export class ScanTargetController {
  constructor(private readonly scanTargets: ScanTargetService) {}

  @Get()
  list(@CurrentUser() user: RequestUser) {
    return this.scanTargets.list(user);
  }

  /** Start verification; returns the DNS TXT record to add. */
  @Post()
  request(@CurrentUser() user: RequestUser, @Body() dto: RequestVerificationDto) {
    return this.scanTargets.requestVerification(user, dto);
  }

  /** Check the challenge now; marks the host verified if it passes. */
  @Post(':id/verify')
  verify(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.scanTargets.verify(user, id);
  }

  @Delete(':id')
  async remove(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    await this.scanTargets.remove(user, id);
    return { ok: true };
  }
}
