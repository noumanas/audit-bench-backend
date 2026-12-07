import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class RequestVerificationDto {
  /** The staging hostname to verify, e.g. "staging.acme.io". Validated again in the service. */
  @IsString()
  @MaxLength(253)
  hostname: string;

  /** Optional path prefixes the scanner may touch; empty means the whole host. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(512, { each: true })
  allowlistPaths?: string[];
}
