import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, Max, Min } from 'class-validator';

const toBoolean = ({ value }: { value: unknown }) =>
  value === true || value === 'true' ? true : value === false || value === 'false' ? false : value;

export class MatchPushToggleDto {
  @ApiProperty({ description: 'Turn auto notifications on or off for this match.' })
  @Transform(toBoolean)
  @IsBoolean()
  enabled!: boolean;
}

export class MatchPushMatchParamDto {
  @ApiProperty({ example: 15731 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  matchId!: number;
}

export class MatchPushListItemDto {
  @ApiProperty({ example: 15731 })
  matchId!: number;

  @ApiProperty({ example: 'RSA' })
  teamA!: string;

  @ApiProperty({ example: 'BAN' })
  teamB!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  matchStatus!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  series!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  toss!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Chase need_run_ball line when present.' })
  chase!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  result!: string | null;

  @ApiProperty()
  notificationsEnabled!: boolean;

  @ApiProperty({ description: 'Toss already sent or baseline-suppressed.' })
  tossHandled!: boolean;

  @ApiProperty({ description: 'Match-start (first ball) already sent or baseline-suppressed.' })
  matchStartHandled!: boolean;

  @ApiProperty({ description: '2nd innings / chase already sent or baseline-suppressed.' })
  chaseHandled!: boolean;

  @ApiProperty({ description: 'Result already sent or baseline-suppressed.' })
  resultHandled!: boolean;

  @ApiProperty({
    type: [String],
    description: 'Player milestone keys already sent or baseline-suppressed (fifty / hundred / fivefer).',
    example: ['fifty:9002:i1'],
  })
  milestonesSent!: string[];

  @ApiPropertyOptional({ type: String, nullable: true, format: 'date-time' })
  enabledAt!: string | null;
}
