import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { parseMilestonesSent } from './match-push.events';

export type MatchPushAlertRow = {
  id: string;
  matchId: number;
  enabled: boolean;
  tossHandled: boolean;
  matchStartHandled: boolean;
  chaseHandled: boolean;
  resultHandled: boolean;
  milestonesSent: string[];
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
    return this.prisma.matchPushAlert.findUnique({ where: { matchId } }).then((row) => (row ? this.map(row) : null));
  }

  findEnabled(): Promise<MatchPushAlertRow[]> {
    return this.prisma.matchPushAlert.findMany({ where: { enabled: true } }).then((rows) => rows.map((r) => this.map(r)));
  }

  findAll(): Promise<MatchPushAlertRow[]> {
    return this.prisma.matchPushAlert
      .findMany({ orderBy: { updatedAt: 'desc' } })
      .then((rows) => rows.map((r) => this.map(r)));
  }

  upsertEnable(input: {
    matchId: number;
    enabled: boolean;
    tossHandled: boolean;
    matchStartHandled: boolean;
    chaseHandled: boolean;
    resultHandled: boolean;
    milestonesSent: string[];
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
      matchStartHandled: input.matchStartHandled,
      chaseHandled: input.chaseHandled,
      resultHandled: input.resultHandled,
      milestonesSent: input.milestonesSent,
      lastTossText: input.lastTossText,
      lastChaseText: input.lastChaseText,
      lastResultText: input.lastResultText,
      teamA: input.teamA,
      teamB: input.teamB,
      matchStatus: input.matchStatus,
      series: input.series,
      enabledAt: input.enabledAt,
    };
    return this.prisma.matchPushAlert
      .upsert({
        where: { matchId: input.matchId },
        create: data,
        update: {
          enabled: input.enabled,
          tossHandled: input.tossHandled,
          matchStartHandled: input.matchStartHandled,
          chaseHandled: input.chaseHandled,
          resultHandled: input.resultHandled,
          milestonesSent: input.milestonesSent,
          lastTossText: input.lastTossText,
          lastChaseText: input.lastChaseText,
          lastResultText: input.lastResultText,
          teamA: input.teamA,
          teamB: input.teamB,
          matchStatus: input.matchStatus,
          series: input.series,
          enabledAt: input.enabledAt,
        },
      })
      .then((row) => this.map(row));
  }

  markEventSent(
    matchId: number,
    patch: Partial<{
      tossHandled: boolean;
      matchStartHandled: boolean;
      chaseHandled: boolean;
      resultHandled: boolean;
      milestonesSent: string[];
      lastTossText: string | null;
      lastChaseText: string | null;
      lastResultText: string | null;
      teamA: string | null;
      teamB: string | null;
      matchStatus: string | null;
      series: string | null;
    }>,
  ): Promise<MatchPushAlertRow> {
    return this.prisma.matchPushAlert
      .update({
        where: { matchId },
        data: patch,
      })
      .then((row) => this.map(row));
  }

  private map(row: {
    id: string;
    matchId: number;
    enabled: boolean;
    tossHandled: boolean;
    matchStartHandled: boolean;
    chaseHandled: boolean;
    resultHandled: boolean;
    milestonesSent: unknown;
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
  }): MatchPushAlertRow {
    return {
      ...row,
      milestonesSent: parseMilestonesSent(row.milestonesSent),
    };
  }
}
