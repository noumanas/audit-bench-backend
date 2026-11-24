import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { DoraService } from './dora.service';
import { GithubModule } from '../github/github.module';
import { QuotaModule } from '../quota/quota.module';

@Module({
  imports: [GithubModule, QuotaModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService, DoraService],
})
export class AnalyticsModule {}
