import { IsOptional, IsString, MaxLength } from 'class-validator';

export class TriggerScanDto {
  /** A verified scan target's id. */
  @IsString()
  @MaxLength(64)
  targetId: string;

  /** Optional focus, e.g. "the /orders route changed in PR #12". */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  objective?: string;
}
