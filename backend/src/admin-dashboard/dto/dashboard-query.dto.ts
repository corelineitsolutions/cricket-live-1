import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, ValidateIf } from 'class-validator';
import { ACTIVITY_WINDOWS, type ActivityWindow } from './dashboard.dto';

export class DashboardQueryDto {
  @ApiPropertyOptional({
    enum: ACTIVITY_WINDOWS,
    description: 'Rolling window for the recent-active list. Ignored when activeFrom is set.',
    example: '24h',
  })
  @IsOptional()
  @IsIn([...ACTIVITY_WINDOWS])
  window?: ActivityWindow;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'Custom last-seen from (ISO). Use with activeTo for a custom range.',
  })
  @IsOptional()
  @IsISO8601()
  activeFrom?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'Custom last-seen to (ISO). Defaults to now when activeFrom is set.',
  })
  @ValidateIf((o: DashboardQueryDto) => o.activeTo !== undefined && o.activeTo !== null && o.activeTo !== '')
  @IsOptional()
  @IsISO8601()
  activeTo?: string;
}
