import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { AdminOnly } from '../common/guards/admin-auth.guard';
import { MatchPushListItemDto, MatchPushToggleDto } from './dto/match-push.dto';
import { PushResultDto, PushStatusDto, SendNotificationDto } from './dto/send-notification.dto';
import { FcmService } from './fcm.service';
import { MatchPushService } from './match-push.service';

@ApiTags('Admin notifications')
@AdminOnly()
@Controller({ path: 'admin/notifications', version: '1' })
export class AdminNotificationsController {
  constructor(
    private readonly fcm: FcmService,
    private readonly matchPush: MatchPushService,
  ) {}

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

  @Get('matches')
  @ApiOperation({
    summary: 'List homeList matches with auto-notification toggles',
    description:
      'Live / upcoming / finished rows from homeList. Turning ON baselines existing toss/match-start/2nd-innings/result and already-reached fifties/centuries/5-fors so only future milestones are pushed.',
  })
  @ApiOkResponse({ type: [MatchPushListItemDto] })
  @ApiUnauthorizedResponse({ type: ErrorResponseDto })
  listMatches() {
    return this.matchPush.listMatches();
  }

  @Patch('matches/:matchId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enable or disable auto notifications for one match',
    description:
      'When enabling mid-match, already-visible toss / match-start / 2nd-innings / result and scorecard fifties / centuries / 5-wicket hauls are marked handled (no catch-up push).',
  })
  @ApiOkResponse({ type: MatchPushListItemDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ErrorResponseDto })
  setMatch(
    @Param('matchId', ParseIntPipe) matchId: number,
    @Body() dto: MatchPushToggleDto,
  ) {
    return this.matchPush.setEnabled(matchId, dto.enabled);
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
