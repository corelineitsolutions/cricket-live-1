import { Module } from '@nestjs/common';
import { FeedsModule } from '../feeds/feeds.module';
import { FirebaseModule } from '../firebase/firebase.module';
import { MatchesModule } from '../matches/matches.module';
import { AdminDevicesController } from './admin-devices.controller';
import { AdminNotificationsController } from './admin-notifications.controller';
import { FcmController } from './fcm.controller';
import { FcmRepository } from './fcm.repository';
import { FcmService } from './fcm.service';
import { MatchPushRepository } from './match-push.repository';
import { MatchPushScheduler } from './match-push.scheduler';
import { MatchPushService } from './match-push.service';

@Module({
  imports: [FirebaseModule, FeedsModule, MatchesModule],
  controllers: [FcmController, AdminDevicesController, AdminNotificationsController],
  providers: [FcmRepository, FcmService, MatchPushRepository, MatchPushService, MatchPushScheduler],
  exports: [FcmService, MatchPushService],
})
export class FcmModule {}
