import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { logEvent } from '../common/utils/structured-log';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../database/prisma.service';
import { normalizeAskQuestion } from './llm/mock-llm.provider';
import type { LlmToolCall } from './llm/llm.types';

const WEAK_ANSWER =
  /could not|can'?t help|cannot help|no information|don'?t have|do not have|unable to|try again|didn'?t catch|समझ नहीं आया|माफ़|नहीं\s*मिला|डेटा नहीं मिला|Archive answers need|open a match|मैच खोलकर|लाइव स्कोर चाहिए|needs live score|फ़ाइनल विजेता नहीं|लीडरबोर्ड नहीं|for routing training|i can help with live scores/i;

/** Live-volatile tools — never freeze their answers into the learned cache. */
const LIVE_VOLATILE_TOOLS = new Set([
  'get_match',
  'get_scorecard',
  'get_recent_commentary',
  'get_live_matches',
  'get_upcoming_matches',
  'get_recent_matches',
  'project_score',
  'project_next_overs',
  'get_first_overs_score',
  'get_win_probability',
  'get_toss_prediction',
  'calculate_required_rate',
  'suggest_fantasy_xi',
  'get_pitch_conditions',
]);

/**
 * Archive / knowledge tools safe to freeze as a fixed replay answer.
 * H2H, WC results, career history, ICC tables, etc.
 */
const LEARNABLE_STABLE_TOOLS = new Set([
  'get_head_to_head',
  'get_event_results',
  'get_event_titles',
  'get_event_leaders',
  'get_format_leaders',
  'get_event_standings',
  'get_event_team_matches',
  'get_event_extremes',
  'get_event_awards',
  'get_event_phase_stats',
  'get_venue_history',
  'get_team_phase_stats',
  'get_player_history',
  'get_icc_rankings',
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

/** True when this ask can be saved for fingerprint replay (never live score). */
export function isDurableLearnableAsk(input: {
  toolsUsed?: string[];
  answer?: string | null;
}): boolean {
  if (isWeakAskAnswer(input.answer)) return false;
  const tools = (input.toolsUsed ?? []).filter((t) => t && t !== 'learned_ask');
  if (tools.some((t) => LIVE_VOLATILE_TOOLS.has(t))) return false;
  // Direct knowledge (no tools) is fine.
  if (tools.length === 0) return true;
  return tools.every((t) => LEARNABLE_STABLE_TOOLS.has(t));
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
   * Save a good durable answer immediately (H2H / WC / career / knowledge).
   * Fire-and-forget — does not re-run tools.
   */
  async learnDurableSuccess(input: {
    question: string;
    language: string;
    answer: string;
    toolsUsed?: string[];
    toolPlan?: LlmToolCall[] | null;
  }): Promise<void> {
    if (!this.config.aiLogQuestions || !this.config.aiAutoLearn) return;
    if (
      !isDurableLearnableAsk({
        toolsUsed: input.toolsUsed,
        answer: input.answer,
      })
    ) {
      return;
    }
    const fingerprint = askFingerprint(input.question);
    if (!fingerprint || this.learning.has(fingerprint)) return;
    this.learning.add(fingerprint);
    try {
      const existing = await this.prisma.aiLearnedAsk.findUnique({ where: { fingerprint } });
      if (existing?.fixedAnswer && !isWeakAskAnswer(existing.fixedAnswer)) return;
      await this.saveLearned({
        question: input.question,
        language: input.language,
        fixedAnswer: input.answer,
        toolPlan: input.toolPlan ?? null,
        source: 'auto',
      });
    } catch (error) {
      logEvent(this.logger, 'warn', 'ai-auto-learn-durable-failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
    } finally {
      this.learning.delete(fingerprint);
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

    const fingerprint = askFingerprint(input.question);
    if (!fingerprint || this.learning.has(fingerprint)) return;
    this.learning.add(fingerprint);
    try {
      const existing = await this.prisma.aiLearnedAsk.findUnique({ where: { fingerprint } });
      if (existing?.fixedAnswer && !isWeakAskAnswer(existing.fixedAnswer)) return;

      // Success path is handled by learnDurableSuccess; only heal weak / Needs-review here.
      if (!isWeakAskAnswer(input.previousAnswer)) return;

      const better = await input.composeBetter();
      if (!better || isWeakAskAnswer(better.answer)) return;
      if (
        !isDurableLearnableAsk({
          toolsUsed: better.toolPlan.map((c) => c.name),
          answer: better.answer,
        })
      ) {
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

  /**
   * Backfill learned cache from the Ask training log (5k+ rows).
   * Scans many log rows, learns unique durable fingerprints (stable tools / knowledge only).
   * Caps compose work per call so admin requests stay responsive — click again to continue.
   */
  async backfillFromLog(input: {
    limit?: number;
    maxLearn?: number;
    compose: (question: string, language: 'en' | 'hi') => Promise<{
      answer: string;
      toolsUsed: string[];
      toolPlan: LlmToolCall[];
    } | null>;
  }): Promise<{ scanned: number; unique: number; learned: number; skipped: number }> {
    if (!this.config.aiLogQuestions || !this.config.aiAutoLearn) {
      return { scanned: 0, unique: 0, learned: 0, skipped: 0 };
    }
    const take = Math.min(Math.max(input.limit ?? 2000, 1), 5000);
    const maxLearn = Math.min(Math.max(input.maxLearn ?? 150, 1), 300);
    const rows = await this.prisma.aiTrainingQuestion.findMany({
      where: { outcome: 'answered' },
      orderBy: { createdAt: 'desc' },
      take,
      select: { question: true, language: true, toolsUsed: true, answerPreview: true },
    });

    const byFp = new Map<
      string,
      { question: string; language: 'en' | 'hi'; toolsUsed: string[]; answerPreview: string | null }
    >();
    for (const row of rows) {
      const fp = askFingerprint(row.question);
      if (!fp || byFp.has(fp)) continue;
      const tools = Array.isArray(row.toolsUsed)
        ? row.toolsUsed.filter((t): t is string => typeof t === 'string')
        : [];
      const looksLive = tools.some((t) => LIVE_VOLATILE_TOOLS.has(t));
      if (looksLive) continue;
      if (tools.length > 0 && !tools.every((t) => LEARNABLE_STABLE_TOOLS.has(t) || t === 'learned_ask')) {
        continue;
      }
      byFp.set(fp, {
        question: row.question,
        language: row.language === 'hi' ? 'hi' : 'en',
        toolsUsed: tools,
        answerPreview: row.answerPreview?.trim() || null,
      });
    }

    let learned = 0;
    let skipped = 0;
    for (const [fp, item] of byFp) {
      if (learned >= maxLearn) break;
      if (this.learning.has(fp)) {
        skipped += 1;
        continue;
      }
      this.learning.add(fp);
      try {
        const existing = await this.prisma.aiLearnedAsk.findUnique({ where: { fingerprint: fp } });
        if (existing?.fixedAnswer && !isWeakAskAnswer(existing.fixedAnswer)) {
          skipped += 1;
          continue;
        }

        // Short complete previews can be saved without a tool re-run.
        const preview = item.answerPreview;
        if (
          preview &&
          preview.length < 280 &&
          isDurableLearnableAsk({ toolsUsed: item.toolsUsed, answer: preview })
        ) {
          const saved = await this.saveLearned({
            question: item.question,
            language: item.language,
            fixedAnswer: preview,
            toolPlan: null,
            source: 'auto',
          });
          if (saved) {
            learned += 1;
            continue;
          }
        }

        const composed = await input.compose(item.question, item.language);
        if (
          !composed ||
          !isDurableLearnableAsk({
            toolsUsed: composed.toolPlan.map((c) => c.name),
            answer: composed.answer,
          })
        ) {
          skipped += 1;
          continue;
        }
        const saved = await this.saveLearned({
          question: item.question,
          language: item.language,
          fixedAnswer: composed.answer,
          toolPlan: composed.toolPlan,
          source: 'auto',
        });
        if (saved) learned += 1;
        else skipped += 1;
      } catch {
        skipped += 1;
      } finally {
        this.learning.delete(fp);
      }
    }

    logEvent(this.logger, 'log', 'ai-auto-learn-backfill', {
      scanned: rows.length,
      unique: byFp.size,
      learned,
      skipped,
      maxLearn,
    });
    return { scanned: rows.length, unique: byFp.size, learned, skipped };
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

export { LIVE_VOLATILE_TOOLS, LEARNABLE_STABLE_TOOLS };
