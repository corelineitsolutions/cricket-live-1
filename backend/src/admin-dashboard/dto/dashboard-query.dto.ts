import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, ValidateIf } from 'class-validator';
import { ACTIVITY_WINDOWS, DOWNLOAD_WINDOWS, type ActivityWindow, type DownloadWindow } from './dashboard.dto';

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

  @ApiPropertyOptional({
    enum: DOWNLOAD_WINDOWS,
    description: 'Download count window. Ignored when downloadFrom is set. Defaults to today (UTC).',
    example: 'today',
  })
  @IsOptional()
  @IsIn([...DOWNLOAD_WINDOWS])
  downloadWindow?: DownloadWindow;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'Custom download-count from (ISO). Use with downloadTo for a custom range.',
  })
  @IsOptional()
  @IsISO8601()
  downloadFrom?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'Custom download-count to (ISO). Defaults to now when downloadFrom is set.',
  })
  @ValidateIf((o: DashboardQueryDto) => o.downloadTo !== undefined && o.downloadTo !== null && o.downloadTo !== '')
  @IsOptional()
  @IsISO8601()
  downloadTo?: string;
}
