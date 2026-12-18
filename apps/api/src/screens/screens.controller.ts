import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { CommandsService } from './commands.service';
import { KioskService } from './kiosk.service';
import { ManifestService } from './manifest.service';
import { ClaimScreenDto, KioskReleaseDto, ReplaceScreenDto, SendCommandDto, SetKioskPinDto, SetPlaylistDto, UpdateScreenDto } from './screen.dto';
import { ScreensService } from './screens.service';

@Controller()
export class ScreensController {
  constructor(
    private readonly screens: ScreensService,
    private readonly commands: CommandsService,
    private readonly kiosk: KioskService,
    private readonly manifests: ManifestService,
  ) {}

  @Get('screens')
  list(@CurrentUser() user: AuthUser) {
    return this.screens.list(user);
  }

  /** The Live wall polls this every few seconds. Before screens/:id, which would reject "live". */
  @Get('screens/live')
  live(@CurrentUser() user: AuthUser) {
    return this.screens.live(user);
  }

  /** Models, Android versions and what they can do, counted. Before screens/:id. */
  @Get('screens/fleet')
  fleet(@CurrentUser() user: AuthUser) {
    return this.screens.fleet(user);
  }

  /** What the screen shows at a chosen time (default now), from today's playlists and schedules. */
  @Get('screens/:id/preview')
  async preview(@Param('id', ParseUUIDPipe) id: string, @Query('at') at: string | undefined, @CurrentUser() user: AuthUser) {
    await this.screens.assertVisible(id, user);
    const when = at ? new Date(at) : new Date();
    if (Number.isNaN(when.getTime()) || Math.abs(when.getTime() - Date.now()) > 400 * 86_400_000) {
      throw new BadRequestException('Pick a time within a year from now');
    }
    return this.manifests.preview(id, when);
  }

  @Get('screens/:id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.screens.detail(id, user);
  }

  /** Limited so a pairing code cannot be guessed by trying many. */
  @Post('screens/claim')
  @Roles('HO_ADMIN')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  claim(@Body() dto: ClaimScreenDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.screens.claim(dto, user, req.ip);
  }

  /** A factory-reset or swapped TV takes over this screen with the code it shows. Limited like claim. */
  @Post('screens/:id/replace')
  @Roles('HO_ADMIN')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  replace(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReplaceScreenDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.screens.replaceDevice(id, dto.pairingCode, user, req.ip);
  }

  @Patch('screens/:id')
  @Roles('HO_ADMIN')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateScreenDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.screens.update(id, dto, user, req.ip);
  }

  @Put('screens/:id/playlist')
  @Roles('HO_ADMIN')
  setPlaylist(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetPlaylistDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.screens.setPlaylist(id, dto.playlistId, user, req.ip);
  }

  @Delete('screens/:id')
  @Roles('HO_ADMIN')
  @HttpCode(204)
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.screens.remove(id, user, req.ip);
  }

  /** Recent remote commands; the dashboard polls this while one is on its way. */
  @SkipThrottle()
  @Get('screens/:id/commands')
  async listCommands(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    await this.screens.assertVisible(id, user);
    return this.commands.list(id);
  }

  @Post('screens/:id/commands')
  @Roles('HO_ADMIN')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  sendCommand(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SendCommandDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.commands.send(id, dto.type, user, req.ip, undefined, dto.type === 'volume' ? { level: dto.level! } : undefined);
  }

  /** Out of kiosk mode, or out of device owner too (K7). Super admins only, with a fresh two-step code. */
  @Post('screens/:id/kiosk-release')
  @Roles('SUPER_ADMIN')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  kioskRelease(@Param('id', ParseUUIDPipe) id: string, @Body() dto: KioskReleaseDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.kiosk.release(id, dto.action, dto.code, dto.confirmName, dto.reason, user, req.ip);
  }

  /** Whether a kiosk PIN is set (never the PIN). */
  @Get('kiosk/pin')
  @Roles('HO_ADMIN')
  kioskPin() {
    return this.kiosk.pinStatus();
  }

  /** Sets or removes the PIN for the local unlock on every TV (K1). Super admins only, with a fresh two-step code. */
  @Put('kiosk/pin')
  @Roles('SUPER_ADMIN')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  setKioskPin(@Body() dto: SetKioskPinDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.kiosk.setPin(dto.pin ?? null, dto.code, user, req.ip);
  }

  @Get('screens/:id/screenshots/:commandId')
  async screenshot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('commandId', ParseUUIDPipe) commandId: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    await this.screens.assertVisible(id, user);
    const path = await this.commands.screenshotFile(id, commandId);
    res.sendFile(path, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
  }

  @Get('branches')
  branches(@CurrentUser() user: AuthUser) {
    return this.screens.branches(user);
  }
}
