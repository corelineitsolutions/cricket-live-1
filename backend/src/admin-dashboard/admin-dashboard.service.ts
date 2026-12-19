import { Injectable } from '@nestjs/common';
import { AdsService } from '../ads/ads.service';
import { RedisKey } from '../common/constants/redis-keys';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../database/prisma.service';
import { FcmService } from '../fcm/fcm.service';
import { LiveScoreService } from '../live-score/live-score.service';
import { WorkerStateRepository, WorkerStatus } from '../live-score/worker-state.repository';
import { RedisService } from '../redis/redis.service';
import { hourBucket, LatiyalQuotaService, UNLIMITED_CALLS } from '../latiyal/latiyal-quota.service';
import { RealtimeMetricsService } from '../websocket/realtime-metrics.service';
import {
  ACTIVITY_WINDOWS,
  DOWNLOAD_WINDOWS,
  type ActivityWindow,
  type DashboardActivityDto,
  type DashboardAskDto,
  type DashboardDownloadsDto,
  type DashboardDto,
  type DashboardProviderDto,
  type DownloadWindow,
  type WorkerHealth,
} from './dto/dashboard.dto';

/** The worker writes its status at least once per poll; idle polls are at most LATIYAL_IDLE_INTERVAL_MS apart. */
const WORKER_SILENCE_FACTOR = 3;
const MIN_WORKER_SILENCE_MS = 120_000;
const RECENT_ACTIVE_LIMIT = 20;

const WINDOW_MS: Record<ActivityWindow, number> = {
  '1h': 1 * 60 * 60 * 1000,
  '7h': 7 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '2d': 2 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

const orNull = <T>(promise: Promise<T>): Promise<T | null> => promise.catch(() => null);
/** A configured hourly limit of 0 means unlimited. */
const limitOrNull = (limit: number): number | null => (limit > 0 ? limit : null);

export function workerHealth(status: WorkerStatus | null, idleIntervalMs: number, now = Date.now()): WorkerHealth {
  if (!status) {
    return 'unknown';
  }
  if (status.state === 'disabled') {
    return 'disabled';
  }
  const expectedGapMs = Math.max(status.nextIntervalMs ?? 0, idleIntervalMs);
  const silentForMs = now - Date.parse(status.updatedAt);
  return silentForMs > Math.max(expectedGapMs * WORKER_SILENCE_FACTOR, MIN_WORKER_SILENCE_MS) ? 'down' : 'up';
}

export type DashboardActivityQuery = {
  window?: ActivityWindow;
  activeFrom?: Date;
  activeTo?: Date;
  downloadWindow?: DownloadWindow;
  downloadFrom?: Date;
  downloadTo?: Date;
};

function utcDayStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Read-only operational summary. Every source is read independently, so one failing
 * dependency shows up as nulls and "down" instead of failing the whole dashboard.
 */
@Injectable()
export class AdminDashboardService {
  constructor(
    private readonly config: AppConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly liveScore: LiveScoreService,
    private readonly workerState: WorkerStateRepository,
    private readonly quota: LatiyalQuotaService,
    private readonly realtime: RealtimeMetricsService,
    private readonly devices: FcmService,
    private readonly ads: AdsService,
  ) {}

  async getDashboard(query: DashboardActivityQuery = {}): Promise<DashboardDto> {
    const [redisStatus, mysqlStatus, liveCount, realtime, devices, ads, status, activity, downloads, ask] = await Promise.all([
      this.redis.ping(),
      this.prisma.ping(),
      orNull(this.liveScore.getLiveBoard().then((board) => board.matches.length)),
      this.realtime.cluster(),
      orNull(this.devices.countSummary()),
      orNull(this.ads.countSummary()),
      orNull(this.workerState.getStatus()),
      this.activitySummary(query),
      this.downloadSummary(query),
      this.askSummary(),
    ]);
    const provider = await this.provider(status);

    return {
      generatedAt: new Date().toISOString(),
      matches: { liveCount },
      realtime: {
        connectedClients: realtime.connections,
        activeMatchRooms: realtime.activeRooms,
        subscriptions: realtime.subscriptions,
        instances: realtime.instances,
      },
      devices: { registered: devices?.registered ?? null, active: devices?.active ?? null },
      activity,
      downloads,
      ask,
      ads: { total: ads?.total ?? null, enabled: ads?.enabled ?? null, visibleNow: ads?.visibleNow ?? null },
      provider,
      dependencies: {
        api: 'up',
        worker: workerHealth(status, this.config.latiyalIdleIntervalMs),
        redis: redisStatus,
        mysql: mysqlStatus,
      },
    };
  }

  private async activitySummary(query: DashboardActivityQuery): Promise<DashboardActivityDto> {
    const now = Date.now();
    const emptyWindows = {
      '1h': null as number | null,
      '7h': null,
      '24h': null,
      '2d': null,
      '7d': null,
    };

    const custom = query.activeFrom != null;
    const selected: ActivityWindow | 'custom' = custom
      ? 'custom'
      : query.window && (ACTIVITY_WINDOWS as readonly string[]).includes(query.window)
        ? query.window
        : '24h';
    const from = custom
      ? query.activeFrom!
      : new Date(now - WINDOW_MS[selected as ActivityWindow]);
    const to = custom ? (query.activeTo ?? new Date(now)) : null;

    const windowCounts = await orNull(
      Promise.all(
        ACTIVITY_WINDOWS.map(async (key) => [key, await this.devices.countSeenBetween(new Date(now - WINDOW_MS[key]))] as const),
      ).then((rows) => Object.fromEntries(rows) as Record<ActivityWindow, number>),
    );

    const [selectedCount, recentRows] = await Promise.all([
      orNull(this.devices.countSeenBetween(from, to ?? undefined)),
      orNull(this.devices.listSeenBetween(from, to ?? undefined, RECENT_ACTIVE_LIMIT)),
    ]);

    return {
      windows: windowCounts
        ? {
            '1h': windowCounts['1h'],
            '7h': windowCounts['7h'],
            '24h': windowCounts['24h'],
            '2d': windowCounts['2d'],
            '7d': windowCounts['7d'],
          }
        : emptyWindows,
      selected,
      from: from.toISOString(),
      to: to ? to.toISOString() : null,
      selectedCount,
      recent: (recentRows ?? []).map((row) => ({
        deviceId: row.deviceId,
        platform: String(row.platform).toLowerCase(),
        appVersion: row.appVersion,
        isActive: row.isActive,
        lastSeenAt: row.lastSeenAt.toISOString(),
      })),
    };
  }

  private async downloadSummary(query: DashboardActivityQuery): Promise<DashboardDownloadsDto> {
    const now = Date.now();
    const custom = query.downloadFrom != null;
    const selected: DownloadWindow | 'custom' = custom
      ? 'custom'
      : query.downloadWindow && (DOWNLOAD_WINDOWS as readonly string[]).includes(query.downloadWindow)
        ? query.downloadWindow
        : 'today';
    const from = custom
      ? query.downloadFrom!
      : selected === '7d'
        ? new Date(now - 7 * 24 * 60 * 60 * 1000)
        : utcDayStart(new Date(now));
    const to = custom ? (query.downloadTo ?? new Date(now)) : null;

    return {
      selected,
      from: from.toISOString(),
      to: to ? to.toISOString() : null,
      count: await orNull(this.devices.countCreatedBetween(from, to ?? undefined)),
    };
  }

  private async askSummary(): Promise<DashboardAskDto> {
    const dayStart = utcDayStart();
    const [questionsToday, last] = await Promise.all([
      orNull(this.prisma.aiTrainingQuestion.count({ where: { createdAt: { gte: dayStart } } })),
      orNull(
        this.prisma.aiTrainingQuestion.findFirst({
          orderBy: { createdAt: 'desc' },
          select: {
            question: true,
            language: true,
            outcome: true,
            matchId: true,
            answerPreview: true,
            createdAt: true,
          },
        }),
      ),
    ]);

    return {
      questionsToday,
      lastQuestion: last
        ? {
            question: last.question,
            language: last.language,
            outcome: last.outcome,
            matchId: last.matchId,
            answerPreview: last.answerPreview,
            createdAt: last.createdAt.toISOString(),
          }
        : null,
    };
  }

  private async provider(status: WorkerStatus | null): Promise<DashboardProviderDto> {
    const [lastSuccess, lastError, quota, onDemandCalls] = await Promise.all([
      orNull(this.workerState.getLastSuccess()),
      orNull(this.workerState.getLastError()),
      orNull(this.quota.getState()),
      orNull(this.redis.get(RedisKey.providerOnDemandQuota(hourBucket(Date.now())))),
    ]);

    return {
      workerState: status?.state ?? null,
      workerMessage: status?.message ? this.redact(status.message) : null,
      workerUpdatedAt: status?.updatedAt ?? null,
      pollingIntervalMs: status?.nextIntervalMs ?? null,
      nextPollAt: status?.nextPollAt ?? null,
      configuredIntervalsMs: {
        idle: this.config.latiyalIdleIntervalMs,
        live: this.config.latiyalLiveIntervalMs,
        active: this.config.latiyalActiveIntervalMs,
      },
      lastSuccessAt: lastSuccess?.at ?? null,
      lastSuccess: lastSuccess
        ? { at: lastSuccess.at, durationMs: lastSuccess.durationMs, liveMatches: lastSuccess.liveMatches }
        : null,
      lastError: lastError
        ? { at: lastError.at, kind: lastError.kind, status: lastError.status, message: this.redact(lastError.message) }
        : null,
      callsThisHour: quota?.callsThisHour ?? null,
      hourlyLimit: limitOrNull(this.config.latiyalMaxCallsPerHour),
      remainingQuota: quota && quota.effectiveRemaining < UNLIMITED_CALLS ? quota.effectiveRemaining : null,
      quotaSource: quota?.source ?? null,
      quotaResetsAt: quota ? (quota.source === 'api' && quota.apiResetAt ? quota.apiResetAt : quota.windowResetAt) : null,
      onDemandCallsThisHour: onDemandCalls === null ? (quota ? 0 : null) : Number(onDemandCalls),
      onDemandHourlyLimit: limitOrNull(this.config.latiyalOnDemandMaxCallsPerHour),
      count429: quota?.count429 ?? null,
      last429At: quota?.last429At ?? null,
      lastStatus: quota?.lastStatus ?? null,
    };
  }

  /** Error text comes from upstream responses; make sure the API token can never be echoed. */
  private redact(message: string): string {
    const token = this.config.latiyalApiToken;
    return token ? message.split(token).join('[redacted]') : message;
  }
}
