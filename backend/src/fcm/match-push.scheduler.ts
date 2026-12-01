import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { logEvent } from '../common/utils/structured-log';
import { MatchPushService } from './match-push.service';

/** Poll homeList + scorecard milestones for admin-enabled matches (~every 45s). */
const TICK_MS = 45_000;

@Injectable()
export class MatchPushScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MatchPushScheduler.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly matchPush: MatchPushService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.matchPush.tick().then((summary) => {
        if (summary.sent > 0) {
          logEvent(this.logger, 'log', 'match-push-tick', summary);
        }
      });
    }, TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
