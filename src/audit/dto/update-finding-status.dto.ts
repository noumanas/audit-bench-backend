import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { FINDING_STATUSES, FindingStatus } from '../../common/finding.schema';
import { FEEDBACK_REASONS, FeedbackReason, MAX_FEEDBACK_COMMENT } from '../../common/feedback-reason';

export class UpdateFindingStatusDto {
  @IsIn(FINDING_STATUSES)
  status!: FindingStatus;

  /** With "won't fix": why. Recorded as feedback on repository and pull request scans. */
  @IsOptional()
  @IsIn(FEEDBACK_REASONS)
  reason?: FeedbackReason;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_FEEDBACK_COMMENT)
  comment?: string;
}
