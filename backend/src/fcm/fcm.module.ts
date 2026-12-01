import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { AdminDevicesController } from './admin-devices.controller';
import { AdminNotificationsController } from './admin-notifications.controller';
import { FcmController } from './fcm.controller';
import { FcmRepository } from './fcm.repository';
import { FcmService } from './fcm.service';

@Module({
  imports: [FirebaseModule],
  controllers: [FcmController, AdminDevicesController, AdminNotificationsController],
  providers: [FcmRepository, FcmService],
  exports: [FcmService],
})
export class FcmModule {}
