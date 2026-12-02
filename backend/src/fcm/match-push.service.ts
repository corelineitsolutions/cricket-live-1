import { Injectable, Logger } from '@nestjs/common';
import { notFound, validationError } from '../common/utils/http-errors';
import { logEvent } from '../common/utils/structured-log';
import { FeedsService } from '../feeds/feeds.service';
import { asRecord, toRecords } from '../latiyal/latiyal.validation';
import { MatchDetailService } from '../matches/match-detail.service';
import { FcmService } from './fcm.service';
import {
  baselineHandled,
  extractHomeListMessages,
  HomeListMatchMessages,
  nextPushEvents,
  parseMilestonesSent,
  pushTitle,
  resolvePlayerMilestones,
  scorecardHasPlayers,
  seedPlayerMilestoneState,
} from './match-push.events';
import { MatchPushRepository } from './match-push.repository';

export type MatchPushListItem = {
  matchId: number;
  teamA: string;
  teamB: string;
  matchStatus: string | null;
  series: string | null;
  toss: string | null;
  chase: string | null;
  result: string | null;
  notificationsEnabled: boolean;
  tossHandled: boolean;
  matchStartHandled: boolean;
  chaseHandled: boolean;
  resultHandled: boolean;
  milestonesSent: string[];
  enabledAt: string | null;
};

@Injectable()
export class MatchPushService {
  private readonly logger = new Logger(MatchPushService.name);
  private ticking = false;

  constructor(
    private readonly repo: MatchPushRepository,
    private readonly feeds: FeedsService,
    private readonly fcm: FcmService,
    private readonly matchDetails: MatchDetailService,
  ) {}

  async listMatches(): Promise<MatchPushListItem[]> {
    const [homeRows, alerts] = await Promise.all([this.loadHomeMessages(), this.repo.findAll()]);
    const byId = new Map(alerts.map((a) => [a.matchId, a]));
    const liveOrSoon = homeRows.filter((m) => {
      const status = (m.matchStatus ?? '').toLowerCase();
      return status === 'live' || status === 'upcoming' || status === 'finished';
    });

    // Prefer homeList order; append enabled alerts missing from feed (edge).
    const seen = new Set<number>();
    const out: MatchPushListItem[] = [];
    for (const m of liveOrSoon) {
      seen.add(m.matchId);
      const alert = byId.get(m.matchId);
      out.push(this.toListItem(m, alert));
    }
    for (const alert of alerts) {
      if (seen.has(alert.matchId) || !alert.enabled) continue;
      out.push({
        matchId: alert.matchId,
        teamA: alert.teamA ?? 'Team A',
        teamB: alert.teamB ?? 'Team B',
        matchStatus: alert.matchStatus,
        series: alert.series,
        toss: alert.lastTossText,
        chase: alert.lastChaseText,
        result: alert.lastResultText,
        notificationsEnabled: alert.enabled,
        tossHandled: alert.tossHandled,
        matchStartHandled: alert.matchStartHandled,
        chaseHandled: alert.chaseHandled,
        resultHandled: alert.resultHandled,
        milestonesSent: alert.milestonesSent,
        enabledAt: alert.enabledAt?.toISOString() ?? null,
      });
    }
    return out;
  }

  async setEnabled(matchId: number, enabled: boolean): Promise<MatchPushListItem> {
    if (!Number.isInteger(matchId) || matchId <= 0) {
      throw validationError('matchId must be a positive integer');
    }
    const messages = (await this.loadHomeMessages()).find((m) => m.matchId === matchId);
    if (!messages && enabled) {
      throw notFound('Match not found on homeList right now');
    }

    const snapshot = messages ?? {
      matchId,
      teamA: 'Team A',
      teamB: 'Team B',
      matchStatus: null,
      series: null,
      toss: null,
      matchStart: null,
      chase: null,
      result: null,
    };

    const handled = enabled
      ? baselineHandled(snapshot)
      : { tossHandled: false, matchStartHandled: false, chaseHandled: false, resultHandled: false };
    // Seed now when scorecard is available; otherwise first tick seeds without catch-up pushes.
    const milestonesSent = enabled ? await this.baselinePlayerMilestones(matchId) : [];
    const row = await this.repo.upsertEnable({
      matchId,
      enabled,
      tossHandled: handled.tossHandled,
      matchStartHandled: handled.matchStartHandled,
      chaseHandled: handled.chaseHandled,
      resultHandled: handled.resultHandled,
      milestonesSent,
      lastTossText: snapshot.toss,
      lastChaseText: snapshot.chase,
      lastResultText: snapshot.result,
      teamA: snapshot.teamA,
      teamB: snapshot.teamB,
      matchStatus: snapshot.matchStatus,
      series: snapshot.series,
      enabledAt: enabled ? new Date() : null,
    });

    logEvent(this.logger, 'log', 'match-push-toggle', {
      matchId,
      enabled,
      tossHandled: row.tossHandled,
      matchStartHandled: row.matchStartHandled,
      chaseHandled: row.chaseHandled,
      resultHandled: row.resultHandled,
      milestonesBaselined: row.milestonesSent.length,
    });

    return this.toListItem(snapshot, row);
  }

  /** Poll homeList + scorecard and send any new milestones for enabled matches. */
  async tick(): Promise<{ checked: number; sent: number }> {
    if (this.ticking) return { checked: 0, sent: 0 };
    this.ticking = true;
    let sent = 0;
    try {
      const enabled = await this.repo.findEnabled();
      if (enabled.length === 0) return { checked: 0, sent: 0 };

      const home = await this.loadHomeMessages();
      const byId = new Map(home.map((m) => [m.matchId, m]));
      for (const alert of enabled) {
        const messages = byId.get(alert.matchId) ?? {
          matchId: alert.matchId,
          teamA: alert.teamA ?? 'Team A',
          teamB: alert.teamB ?? 'Team B',
          matchStatus: alert.matchStatus,
          series: alert.series,
          toss: alert.lastTossText,
          matchStart: null,
          chase: alert.lastChaseText,
          result: alert.lastResultText,
        };

        if (byId.has(alert.matchId)) {
          const events = nextPushEvents(messages, {
            tossHandled: alert.tossHandled,
            matchStartHandled: alert.matchStartHandled,
            chaseHandled: alert.chaseHandled,
            resultHandled: alert.resultHandled,
          });
          for (const ev of events) {
            const push = await this.fcm.sendFromAdmin({
              title: pushTitle(messages, ev.event).slice(0, 200),
              body: ev.body.slice(0, 1000),
              platform: 'all',
              data: {
                matchId: String(messages.matchId),
                event: ev.event,
                type: 'match_auto',
              },
            });
            sent += push.sent;
            const patch: Parameters<MatchPushRepository['markEventSent']>[1] = {
              teamA: messages.teamA,
              teamB: messages.teamB,
              matchStatus: messages.matchStatus,
              series: messages.series,
            };
            if (ev.event === 'toss') {
              patch.tossHandled = true;
              patch.lastTossText = ev.body;
              alert.tossHandled = true;
            } else if (ev.event === 'match_start') {
              patch.matchStartHandled = true;
              alert.matchStartHandled = true;
            } else if (ev.event === 'chase') {
              patch.chaseHandled = true;
              patch.lastChaseText = ev.body;
              alert.chaseHandled = true;
              // 2nd innings implies first ball already happened — heal late match_start rows.
              patch.matchStartHandled = true;
              alert.matchStartHandled = true;
            } else if (ev.event === 'result') {
              patch.resultHandled = true;
              patch.lastResultText = ev.body;
              alert.resultHandled = true;
            }
            await this.repo.markEventSent(alert.matchId, patch);

            logEvent(this.logger, 'log', 'match-push-event', {
              matchId: messages.matchId,
              event: ev.event,
              sent: push.sent,
              skipped: push.skipped,
            });
          }
        }

        // Player milestones: first scorecard after enable only seeds (no catch-up).
        try {
          const card = await this.matchDetails.getScorecard(String(alert.matchId));
          const resolved = resolvePlayerMilestones(card.innings ?? [], alert.milestonesSent);
          if (resolved.action === 'seed') {
            alert.milestonesSent = resolved.milestonesSent;
            await this.repo.markEventSent(alert.matchId, {
              milestonesSent: resolved.milestonesSent,
              teamA: messages.teamA,
              teamB: messages.teamB,
              matchStatus: messages.matchStatus,
              series: messages.series,
            });
            logEvent(this.logger, 'log', 'match-push-milestones-seeded', {
              matchId: alert.matchId,
              keys: resolved.milestonesSent.length,
            });
          } else if (resolved.action === 'emit') {
            for (const ev of resolved.events) {
              const push = await this.fcm.sendFromAdmin({
                title: pushTitle(messages, ev.event).slice(0, 200),
                body: ev.body.slice(0, 1000),
                platform: 'all',
                data: {
                  matchId: String(alert.matchId),
                  event: ev.event,
                  milestoneKey: ev.key,
                  type: 'match_auto',
                },
              });
              sent += push.sent;
              logEvent(this.logger, 'log', 'match-push-event', {
                matchId: alert.matchId,
                event: ev.event,
                key: ev.key,
                sent: push.sent,
                skipped: push.skipped,
              });
            }
            alert.milestonesSent = resolved.milestonesSent;
            await this.repo.markEventSent(alert.matchId, {
              milestonesSent: resolved.milestonesSent,
              teamA: messages.teamA,
              teamB: messages.teamB,
              matchStatus: messages.matchStatus,
              series: messages.series,
            });
          }
        } catch (error) {
          logEvent(this.logger, 'warn', 'match-push-scorecard-failed', {
            matchId: alert.matchId,
            message: error instanceof Error ? error.message : 'unknown',
          });
        }
      }
      return { checked: enabled.length, sent };
    } catch (error) {
      logEvent(this.logger, 'warn', 'match-push-tick-failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
      return { checked: 0, sent };
    } finally {
      this.ticking = false;
    }
  }

  private async baselinePlayerMilestones(matchId: number): Promise<string[]> {
    try {
      const card = await this.matchDetails.getScorecard(String(matchId));
      const innings = card.innings ?? [];
      // Only lock the seed when we actually see players; otherwise first tick seeds.
      if (!scorecardHasPlayers(innings)) return [];
      return seedPlayerMilestoneState(innings);
    } catch {
      return [];
    }
  }

  private async loadHomeMessages(): Promise<HomeListMatchMessages[]> {
    const feed = await this.feeds.get('homeList', {});
    const root = asRecord(feed.data);
    const rows = toRecords(root?.data ?? feed.data);
    const out: HomeListMatchMessages[] = [];
    for (const row of rows) {
      const parsed = extractHomeListMessages(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  private toListItem(
    messages: HomeListMatchMessages,
    alert:
      | {
          enabled: boolean;
          tossHandled: boolean;
          matchStartHandled: boolean;
          chaseHandled: boolean;
          resultHandled: boolean;
          milestonesSent?: unknown;
          enabledAt: Date | null;
        }
      | undefined,
  ): MatchPushListItem {
    return {
      matchId: messages.matchId,
      teamA: messages.teamA,
      teamB: messages.teamB,
      matchStatus: messages.matchStatus,
      series: messages.series,
      toss: messages.toss,
      chase: messages.chase,
      result: messages.result,
      notificationsEnabled: alert?.enabled ?? false,
      tossHandled: alert?.tossHandled ?? false,
      matchStartHandled: alert?.matchStartHandled ?? false,
      chaseHandled: alert?.chaseHandled ?? false,
      resultHandled: alert?.resultHandled ?? false,
      milestonesSent: parseMilestonesSent(alert?.milestonesSent),
      enabledAt: alert?.enabledAt?.toISOString() ?? null,
    };
  }
}
