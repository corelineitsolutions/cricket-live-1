import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsObject, IsOptional, IsString, IsUrl, Matches, MaxLength, MinLength } from 'class-validator';
import { DEVICE_ID_PATTERN, DEVICE_PLATFORMS, DevicePlatformValue } from './register-device.dto';

export const PUSH_PLATFORMS = ['all', ...DEVICE_PLATFORMS] as const;
export type PushPlatformFilter = (typeof PUSH_PLATFORMS)[number];

const lowerCase = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class SendNotificationDto {
  @ApiProperty({ example: 'Match starting soon', minLength: 1, maxLength: 200 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @ApiProperty({ example: 'India vs Australia begins in 10 minutes.', minLength: 1, maxLength: 1000 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  body!: string;

  @ApiPropertyOptional({
    enum: PUSH_PLATFORMS,
    default: 'all',
    description: 'Send to active devices on this platform. Ignored when deviceId is set.',
  })
  @IsOptional()
  @Transform(lowerCase)
  @IsIn(PUSH_PLATFORMS)
  platform?: PushPlatformFilter;

  @ApiPropertyOptional({
    description: 'Optional: send only to this install (same deviceId as FCM register).',
    example: '6f1c0b3e-8a2d-4c7a-9b11-2d5e7a9c1b04',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  @Matches(DEVICE_ID_PATTERN, { message: 'deviceId may contain letters, digits, _ . : - only' })
  deviceId?: string;

  @ApiPropertyOptional({ description: 'Optional image URL shown in the notification.', format: 'uri' })
  @IsOptional()
  @Transform(trim)
  @IsUrl({ require_tld: false })
  @MaxLength(500)
  imageUrl?: string;

  @ApiPropertyOptional({
    description: 'Optional string key/values delivered to the app (e.g. { "matchId": "61521" }).',
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  data?: Record<string, string>;
}

export class PushResultDto {
  @ApiProperty({ example: 'all' })
  platform!: PushPlatformFilter | DevicePlatformValue | 'device';

  @ApiProperty({ example: 120 })
  targeted!: number;

  @ApiProperty({ example: 118 })
  sent!: number;

  @ApiProperty({ example: 2 })
  failed!: number;

  @ApiProperty({ example: 1 })
  deactivated!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    enum: ['firebase_not_configured', 'no_active_devices', null],
  })
  skipped!: 'firebase_not_configured' | 'no_active_devices' | null;
}

export class PushStatusDto {
  @ApiProperty({ description: 'True when FIREBASE_* env is loaded and Admin SDK initialized.' })
  firebaseReady!: boolean;

  @ApiProperty({ example: 200 })
  registered!: number;

  @ApiProperty({ example: 150 })
  active!: number;

  @ApiProperty({ example: 90 })
  android!: number;

  @ApiProperty({ example: 60 })
  ios!: number;
}
