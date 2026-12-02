import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { logEvent } from '../common/utils/structured-log';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../database/prisma.service';
import { normalizeAskQuestion } from './llm/mock-llm.provider';
import type { LlmToolCall } from './llm/llm.types';

const WEAK_ANSWER =
  /could not|can'?t help|cannot help|no information|don'?t have|do not have|unable to|try again|माफ़|नहीं\s*मिला|डेटा नहीं मिला|Archive answers need|open a match|मैच खोलकर|लाइव स्कोर चाहिए|needs live score|फ़ाइनल विजेता नहीं|लीडरबोर्ड नहीं|for routing training|i can help with live scores/i;

/** Live-volatile tools — never freeze their answers into the learned cache. */
const LIVE_VOLATILE_TOOLS = new Set([
  'get_match',
  'get_scorecard',
  'get_recent_commentary',
  'project_score',
  'project_next_overs',
  'get_first_overs_score',
  'get_win_probability',
  'get_toss_prediction',
  'calculate_required_rate',
]);

export interface TrainingQuestionInput {
  question: string;
  language: string;
  matchId?: string | null;
  outcome: string;
  toolsUsed?: string[];
  answer?: string | null;
}

export type LearnedAskRow = {
  id: string;
  fingerprint: string;
  sampleQuestion: string;
  language: string;
  fixedAnswer: string | null;
  toolPlan: LlmToolCall[] | null;
  source: string;
  hitCount: number;
};

/** Stable key so "Aus vs Eng dream11" and near-duplicates hit the same learned row. */
export function askFingerprint(question: string): string {
  return normalizeAskQuestion(question)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\bdream\s*11\b/g, 'dream11')
    .replace(/\bmy\s*11\b/g, 'my11')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

export function isWeakAskAnswer(answer: string | null | undefined): boolean {
  if (!answer || !answer.trim()) return true;
  return WEAK_ANSWER.test(answer.trim());
}

export function askNeedsReview(input: {
  outcome: string;
  toolsUsed?: string[];
  answer?: string | null;
}): boolean {
  const toolsUsed = input.toolsUsed ?? [];
  return (
    input.outcome !== 'answered' ||
    toolsUsed.length === 0 ||
    isWeakAskAnswer(input.answer)
  );
}

/**
 * Opt-in Ask question log + auto-learned replay cache.
 * Writes only when AI_LOG_QUESTIONS=true. Never throws on the ask path.
 */
@Injectable()
export class AiTrainingService {
  private readonly logger = new Logger(AiTrainingService.name);
  private learning = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  async logAsk(input: TrainingQuestionInput): Promise<void> {
    if (!this.config.aiLogQuestions) return;
    const question = input.question.trim().slice(0, 500);
    if (!question) return;
    const answerPreview = (input.answer ?? '').trim().slice(0, 280) || null;
    const toolsUsed = input.toolsUsed ?? [];
    const needsReview = askNeedsReview({
      outcome: input.outcome,
      toolsUsed,
      answer: input.answer,
    });
    try {
      await this.prisma.aiTrainingQuestion.create({
        data: {
          question,
          language: input.language.slice(0, 8),
          matchId: input.matchId?.slice(0, 16) || null,
          outcome: input.outcome.slice(0, 32),
          toolsUsed: toolsUsed as Prisma.InputJsonValue,
          answerPreview,
          needsReview,
        },
      });
    } catch {
      logEvent(this.logger, 'warn', 'ai-training-log-failed');
    }
  }

  async list(opts: { limit: number; needsReviewOnly?: boolean }) {
    const where = opts.needsReviewOnly ? { needsReview: true } : undefined;
    const [items, total, reviewCount, learnedCount] = await Promise.all([
      this.prisma.aiTrainingQuestion.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: opts.limit,
      }),
      this.prisma.aiTrainingQuestion.count(),
      this.prisma.aiTrainingQuestion.count({ where: { needsReview: true } }),
      this.prisma.aiLearnedAsk.count().catch(() => 0),
    ]);
    return {
      loggingEnabled: this.config.aiLogQuestions,
      autoLearnEnabled: this.config.aiLogQuestions && this.config.aiAutoLearn,
      total,
      needsReview: reviewCount,
      learnedCount,
      items: items.map((row) => ({
        id: row.id,
        question: row.question,
        language: row.language,
        matchId: row.matchId,
        outcome: row.outcome,
        toolsUsed: row.toolsUsed,
        answerPreview: row.answerPreview,
        needsReview: row.needsReview,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async listLearned(limit = 50) {
    const rows = await this.prisma.aiLearnedAsk.findMany({
      orderBy: { updatedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
    return {
      autoLearnEnabled: this.config.aiLogQuestions && this.config.aiAutoLearn,
      items: rows.map((row) => ({
        id: row.id,
        fingerprint: row.fingerprint,
        sampleQuestion: row.sampleQuestion,
        language: row.language,
        fixedAnswer: row.fixedAnswer,
        toolPlan: row.toolPlan,
        source: row.source,
        hitCount: row.hitCount,
        updatedAt: row.updatedAt.toISOString(),
      })),
    };
  }

  async findLearned(question: string): Promise<LearnedAskRow | null> {
    if (!this.config.aiLogQuestions) return null;
    const fingerprint = askFingerprint(question);
    if (!fingerprint) return null;
    try {
      const row = await this.prisma.aiLearnedAsk.findUnique({ where: { fingerprint } });
      if (!row) return null;
      return {
        id: row.id,
        fingerprint: row.fingerprint,
        sampleQuestion: row.sampleQuestion,
        language: row.language,
        fixedAnswer: row.fixedAnswer,
        toolPlan: parseToolPlan(row.toolPlan),
        source: row.source,
        hitCount: row.hitCount,
      };
    } catch {
      return null;
    }
  }

  async bumpLearnedHit(id: string): Promise<void> {
    try {
      await this.prisma.aiLearnedAsk.update({
        where: { id },
        data: { hitCount: { increment: 1 } },
      });
    } catch {
      /* ignore */
    }
  }

  async saveLearned(input: {
    question: string;
    language: string;
    fixedAnswer?: string | null;
    toolPlan?: LlmToolCall[] | null;
    source?: 'auto' | 'admin';
  }): Promise<LearnedAskRow | null> {
    const fingerprint = askFingerprint(input.question);
    if (!fingerprint) return null;
    const fixedAnswer = input.fixedAnswer?.trim().slice(0, 2000) || null;
    const toolPlan = input.toolPlan?.length ? input.toolPlan.slice(0, 6) : null;
    if (!fixedAnswer && !toolPlan) return null;
    try {
      const row = await this.prisma.aiLearnedAsk.upsert({
        where: { fingerprint },
        create: {
          fingerprint,
          sampleQuestion: input.question.trim().slice(0, 500),
          language: input.language.slice(0, 8),
          fixedAnswer,
          toolPlan: (toolPlan === null ? Prisma.JsonNull : toolPlan) as unknown as Prisma.InputJsonValue,
          source: input.source ?? 'auto',
        },
        update: {
          sampleQuestion: input.question.trim().slice(0, 500),
          language: input.language.slice(0, 8),
          fixedAnswer,
          toolPlan: (toolPlan === null ? Prisma.JsonNull : toolPlan) as unknown as Prisma.InputJsonValue,
          source: input.source ?? 'auto',
        },
      });
      logEvent(this.logger, 'log', 'ai-auto-learned', {
        fingerprint: fingerprint.slice(0, 80),
        source: row.source,
        hasAnswer: Boolean(fixedAnswer),
        tools: toolPlan?.map((t) => t.name) ?? [],
      });
      return {
        id: row.id,
        fingerprint: row.fingerprint,
        sampleQuestion: row.sampleQuestion,
        language: row.language,
        fixedAnswer: row.fixedAnswer,
        toolPlan: parseToolPlan(row.toolPlan),
        source: row.source,
        hitCount: row.hitCount,
      };
    } catch {
      logEvent(this.logger, 'warn', 'ai-auto-learn-save-failed');
      return null;
    }
  }

  /**
   * After a weak / Needs-review answer, try to learn a durable reply (knowledge or stable tools).
   * Fire-and-forget from the ask path — never blocks the user.
   */
  async tryAutoLearn(input: {
    question: string;
    language: 'en' | 'hi';
    matchId?: string | null;
    previousAnswer?: string | null;
    composeBetter: () => Promise<{ answer: string; toolsUsed: string[]; toolPlan: LlmToolCall[] } | null>;
  }): Promise<void> {
    if (!this.config.aiLogQuestions || !this.config.aiAutoLearn) return;
    if (!isWeakAskAnswer(input.previousAnswer)) return;

    const fingerprint = askFingerprint(input.question);
    if (!fingerprint || this.learning.has(fingerprint)) return;
    this.learning.add(fingerprint);
    try {
      const existing = await this.prisma.aiLearnedAsk.findUnique({ where: { fingerprint } });
      if (existing?.fixedAnswer && !isWeakAskAnswer(existing.fixedAnswer)) return;

      const better = await input.composeBetter();
      if (!better || isWeakAskAnswer(better.answer)) return;
      if (better.toolPlan.some((c) => LIVE_VOLATILE_TOOLS.has(c.name))) {
        // Don't freeze live score snapshots; only keep if we also have a non-live plan.
        return;
      }
      await this.saveLearned({
        question: input.question,
        language: input.language,
        fixedAnswer: better.answer,
        toolPlan: better.toolPlan,
        source: 'auto',
      });
    } catch (error) {
      logEvent(this.logger, 'warn', 'ai-auto-learn-failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
    } finally {
      this.learning.delete(fingerprint);
    }
  }
}

function parseToolPlan(raw: unknown): LlmToolCall[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: LlmToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.name !== 'string' || !row.name) continue;
    out.push({
      id: typeof row.id === 'string' ? row.id : `learned_${out.length + 1}`,
      name: row.name,
      arguments: typeof row.arguments === 'string' ? row.arguments : JSON.stringify(row.arguments ?? {}),
    });
  }
  return out.length ? out : null;
}

export { LIVE_VOLATILE_TOOLS };
