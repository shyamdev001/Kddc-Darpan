import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { BroadcastReach, BroadcastsResponse, StreamHostsResponse } from '@darpan/shared';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { BroadcastReachQuery, StartBroadcastDto, StreamHostsDto } from './broadcast.dto';
import { BroadcastsService } from './broadcasts.service';
import { StepUpService } from '../auth/step-up.service';

/** Head office only: one wrong broadcast reaches every branch at once. */
@Controller('broadcasts')
@Roles('HO_ADMIN')
export class BroadcastsController {
  constructor(
    private readonly broadcasts: BroadcastsService,
    private readonly stepUp: StepUpService,
  ) {}

  @Get()
  list(): Promise<BroadcastsResponse> {
    return this.broadcasts.list();
  }

  /** Which of these screens can play a YouTube link: the form warns before anything starts. */
  @Get('reach')
  reach(@Query() q: BroadcastReachQuery): Promise<BroadcastReach> {
    return this.broadcasts.reach(q.level, q.targetId);
  }

  @Get('stream-hosts')
  streamHosts(): Promise<StreamHostsResponse> {
    return this.broadcasts.streamHosts();
  }

  /** SEC5: which hosts direct live links may come from. Super admin, with a fresh code. */
  @Put('stream-hosts')
  @Roles('SUPER_ADMIN')
  async setStreamHosts(@Body() dto: StreamHostsDto, @CurrentUser() user: AuthUser, @Req() req: Request): Promise<StreamHostsResponse> {
    await this.stepUp.confirmAll(user, req, 'the list of allowed stream hosts');
    return this.broadcasts.setStreamHosts(dto.hosts, user, req.ip);
  }

  @Post()
  async start(@Body() dto: StartBroadcastDto, @CurrentUser() user: AuthUser, @Req() req: Request): Promise<BroadcastsResponse> {
    if (dto.level === 'ALL') await this.stepUp.confirmAll(user, req, 'a broadcast to All');
    return this.broadcasts.start(dto, user, req.ip);
  }

  @Post(':id/stop')
  @HttpCode(200)
  stop(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() req: Request): Promise<BroadcastsResponse> {
    return this.broadcasts.stop(id, user, req.ip);
  }
}
