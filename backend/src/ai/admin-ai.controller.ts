import { Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { AdminOnly } from '../common/guards/admin-auth.guard';
import { AppConfigService } from '../config/app-config.service';
import { AiService } from './ai.service';
import { AiTrainingService } from './ai-training.service';
import { AiUsageService, utcDay } from './ai-usage.service';

class AiUsageQueryDto {
  @ApiPropertyOptional({ default: 30, minimum: 1, maximum: 90 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  days: number = 30;
}

class AiTrainingQueryDto {
  @ApiPropertyOptional({ default: 100, minimum: 1, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit: number = 100;

  @ApiPropertyOptional({ description: 'Only rows marked needsReview' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  needsReview?: boolean;
}

class AiBackfillQueryDto {
  @ApiPropertyOptional({ default: 2000, minimum: 1, maximum: 5000, description: 'Training-log rows to scan' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  limit: number = 2000;

  @ApiPropertyOptional({ default: 150, minimum: 1, maximum: 300, description: 'Max new learned rows this call' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(300)
  maxLearn: number = 150;
}

@ApiTags('Admin AI')
@AdminOnly()
@Controller({ path: 'admin/ai', version: '1' })
export class AdminAiController {
  constructor(
    private readonly ai: AiService,
    private readonly usage: AiUsageService,
    private readonly training: AiTrainingService,
    private readonly config: AppConfigService,
  ) {}

  @Get('overview')
  @ApiOperation({
    summary: 'AI assistant status and aggregate usage',
    description:
      'Configuration status, limits and daily counters. Question text is only available via GET /admin/ai/training-questions when AI_LOG_QUESTIONS=true.',
  })
  @ApiOkResponse({ description: 'Status, limits, today and daily history.' })
  async overview(@Query() query: AiUsageQueryDto) {
    const readiness = this.ai.readiness();
    const [tokensUsedToday, today, history] = await Promise.all([
      this.ai.tokensUsedToday(),
      this.usage.readDay(utcDay()).catch(() => null),
      this.usage.history(query.days).catch(() => null),
    ]);
    return {
      status: {
        enabled: this.config.aiEnabled,
        ready: readiness.ready,
        reason: readiness.reason,
        provider: this.ai.providerName,
        model: this.ai.modelName,
        mocked: this.ai.mocked,
        logQuestions: this.config.aiLogQuestions,
        dailyTokenBudget: this.config.aiDailyTokenBudget,
        tokensUsedToday,
        costPer1kInputTokens: this.config.llmCostPer1kInputTokens,
        costPer1kOutputTokens: this.config.llmCostPer1kOutputTokens,
      },
      limits: {
        perDevicePerMinute: this.config.aiRequestsPerDevicePerMinute,
        perDevicePerDay: this.config.aiRequestsPerDevicePerDay,
        perIpPerMinute: this.config.aiRequestsPerIpPerMinute,
        maxConcurrentPerInstance: this.config.aiMaxConcurrent,
        requestTimeoutMs: this.config.aiRequestTimeoutMs,
        maxOutputTokens: this.config.llmMaxOutputTokens,
      },
      today,
      history,
    };
  }

  @Get('training-questions')
  @ApiOperation({
    summary: 'Recent Ask questions for routing training',
    description: 'Requires AI_LOG_QUESTIONS=true on the API. Newest first.',
  })
  @ApiOkResponse({ description: 'Logged questions and review flags.' })
  async trainingQuestions(@Query() query: AiTrainingQueryDto) {
    return this.training.list({ limit: query.limit, needsReviewOnly: query.needsReview === true });
  }

  @Get('learned-asks')
  @ApiOperation({
    summary: 'Auto-learned Ask answers',
    description:
      'Fingerprinted durable asks (H2H / events / career / knowledge) saved for replay. Live score tools are never frozen.',
  })
  @ApiOkResponse({ description: 'Learned ask cache.' })
  async learnedAsks(@Query() query: AiTrainingQueryDto) {
    return this.training.listLearned(query.limit);
  }

  @Post('learned-asks/backfill')
  @ApiOperation({
    summary: 'Backfill learned asks from the training log',
    description:
      'Scans Ask logs (up to 5k) for unique durable fingerprints (H2H, WC, career, …), saves short complete previews or re-composes with stable tools. Caps learns per call — run again to continue.',
  })
  @ApiOkResponse({ description: 'Backfill counts.' })
  async backfillLearnedAsks(@Query() query: AiBackfillQueryDto) {
    return this.ai.backfillLearnedAsks(query.limit, query.maxLearn);
  }
}
