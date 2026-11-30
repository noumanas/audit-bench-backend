import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequestUser } from '../auth/types';
import { ReviewRulesService } from './review-rules.service';
import { CreateReviewRuleDto, UpdateReviewRuleDto } from './dto/review-rule.dto';
import { UpdateReviewSettingsDto } from './dto/review-settings.dto';
import { DEFAULT_THRESHOLDS, REVIEW_TOOLS, THRESHOLD_LIMITS } from '../common/review-thresholds';
import { ruffAvailable } from '../audit/stage1/ruff-check';
import { isSemgrepInstalled } from '../audit/stage1/semgrep-check';
import { FEEDBACK_REASONS, FeedbackReason } from '../common/feedback-reason';

@Controller('review-rules')
@UseGuards(JwtAuthGuard)
export class ReviewRulesController {
  constructor(private readonly rules: ReviewRulesService) {}

  @Get()
  list(@CurrentUser() user: RequestUser) {
    return this.rules.list(user);
  }

  /** Accepted / dismissed / ignored findings on closed PRs, last 90 days. */
  @Get('outcomes')
  outcomes(@CurrentUser() user: RequestUser) {
    return this.rules.outcomes(user);
  }

  /** Precision, acceptance, dismissal, discussion outcomes and token cost of PR reviews, last 90 days. */
  @Get('quality')
  quality(@CurrentUser() user: RequestUser) {
    return this.rules.quality(user);
  }

  /** Findings developers disagreed with, and why, last 90 days: the queue for benchmark cases and rule fixes. */
  @Get('disputed')
  disputed(@CurrentUser() user: RequestUser, @Query('reason') reason?: string) {
    if (reason && !FEEDBACK_REASONS.includes(reason as FeedbackReason)) {
      throw new BadRequestException(`reason must be one of: ${FEEDBACK_REASONS.join(', ')}`);
    }
    return this.rules.disputed(user, { reason });
  }

  /** How strict reviews are for this team or account, with the defaults and allowed ranges for the form. */
  @Get('settings')
  async settings(@CurrentUser() user: RequestUser) {
    const [thresholds, ruff, semgrep] = await Promise.all([this.rules.thresholds(user), ruffAvailable(), isSemgrepInstalled()]);
    return {
      thresholds,
      defaults: DEFAULT_THRESHOLDS,
      limits: THRESHOLD_LIMITS,
      tools: REVIEW_TOOLS,
      // Tools that are external programs: switching one on does nothing if the server doesn't have it.
      installed: { ruff, semgrep },
    };
  }

  @Patch('settings')
  updateSettings(@CurrentUser() user: RequestUser, @Body() dto: UpdateReviewSettingsDto) {
    return this.rules.updateThresholds(user, dto);
  }

  @Post()
  create(@CurrentUser() user: RequestUser, @Body() dto: CreateReviewRuleDto) {
    return this.rules.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: RequestUser, @Param('id') id: string, @Body() dto: UpdateReviewRuleDto) {
    return this.rules.update(user, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.rules.remove(user, id);
  }
}
