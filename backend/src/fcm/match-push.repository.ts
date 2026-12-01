import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

export type MatchPushAlertRow = {
  id: string;
  matchId: number;
  enabled: boolean;
  tossHandled: boolean;
  chaseHandled: boolean;
  resultHandled: boolean;
  lastTossText: string | null;
  lastChaseText: string | null;
  lastResultText: string | null;
  teamA: string | null;
  teamB: string | null;
  matchStatus: string | null;
  series: string | null;
  enabledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class MatchPushRepository {
  constructor(private readonly prisma: PrismaService) {}

  findByMatchId(matchId: number): Promise<MatchPushAlertRow | null> {
    return this.prisma.matchPushAlert.findUnique({ where: { matchId } });
  }

  findEnabled(): Promise<MatchPushAlertRow[]> {
    return this.prisma.matchPushAlert.findMany({ where: { enabled: true } });
  }

  findAll(): Promise<MatchPushAlertRow[]> {
    return this.prisma.matchPushAlert.findMany({ orderBy: { updatedAt: 'desc' } });
  }

  upsertEnable(input: {
    matchId: number;
    enabled: boolean;
    tossHandled: boolean;
    chaseHandled: boolean;
    resultHandled: boolean;
    lastTossText: string | null;
    lastChaseText: string | null;
    lastResultText: string | null;
    teamA: string | null;
    teamB: string | null;
    matchStatus: string | null;
    series: string | null;
    enabledAt: Date | null;
  }): Promise<MatchPushAlertRow> {
    const data: Prisma.MatchPushAlertUncheckedCreateInput = {
      matchId: input.matchId,
      enabled: input.enabled,
      tossHandled: input.tossHandled,
      chaseHandled: input.chaseHandled,
      resultHandled: input.resultHandled,
      lastTossText: input.lastTossText,
      lastChaseText: input.lastChaseText,
      lastResultText: input.lastResultText,
      teamA: input.teamA,
      teamB: input.teamB,
      matchStatus: input.matchStatus,
      series: input.series,
      enabledAt: input.enabledAt,
    };
    return this.prisma.matchPushAlert.upsert({
      where: { matchId: input.matchId },
      create: data,
      update: {
        enabled: input.enabled,
        tossHandled: input.tossHandled,
        chaseHandled: input.chaseHandled,
        resultHandled: input.resultHandled,
        lastTossText: input.lastTossText,
        lastChaseText: input.lastChaseText,
        lastResultText: input.lastResultText,
        teamA: input.teamA,
        teamB: input.teamB,
        matchStatus: input.matchStatus,
        series: input.series,
        enabledAt: input.enabledAt,
      },
    });
  }

  markEventSent(
    matchId: number,
    patch: Partial<{
      tossHandled: boolean;
      chaseHandled: boolean;
      resultHandled: boolean;
      lastTossText: string | null;
      lastChaseText: string | null;
      lastResultText: string | null;
      teamA: string | null;
      teamB: string | null;
      matchStatus: string | null;
      series: string | null;
    }>,
  ): Promise<MatchPushAlertRow> {
    return this.prisma.matchPushAlert.update({
      where: { matchId },
      data: patch,
    });
  }
}
