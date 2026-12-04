import { IsEnum, IsOptional, ValidateIf } from 'class-validator';
import { SupportAbuseLabel } from '../../../generated/prisma/client';

export class FlagSupportUserDto {
  @IsOptional()
  @ValidateIf((_, value: unknown) => value !== null && value !== undefined)
  @IsEnum(SupportAbuseLabel)
  label: SupportAbuseLabel | null = null;
}
