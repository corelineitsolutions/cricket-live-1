import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { AdminOnly } from '../common/guards/admin-auth.guard';
import { PushResultDto, PushStatusDto, SendNotificationDto } from './dto/send-notification.dto';
import { FcmService } from './fcm.service';

@ApiTags('Admin notifications')
@AdminOnly()
@Controller({ path: 'admin/notifications', version: '1' })
export class AdminNotificationsController {
  constructor(private readonly fcm: FcmService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Firebase + device counts for the Notifications screen',
    description: 'Shows whether Firebase Admin is configured and how many active Android / iOS devices can receive pushes.',
  })
  @ApiOkResponse({ type: PushStatusDto })
  @ApiUnauthorizedResponse({ type: ErrorResponseDto })
  status() {
    return this.fcm.pushStatus();
  }

  @Post('send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send a push notification via FCM',
    description: [
      'Broadcast to active devices filtered by platform (all / android / ios),',
      'or set deviceId to send a test push to one install.',
      'Requires FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY on the API.',
    ].join(' '),
  })
  @ApiOkResponse({ type: PushResultDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ErrorResponseDto })
  send(@Body() dto: SendNotificationDto) {
    return this.fcm.sendFromAdmin(dto);
  }
}
