import { ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from './auth.types';
import { TwoFactorService } from './two-factor.service';

/** Header the dashboard sends the code in, after the API asked for one. */
export const CONFIRM_CODE_HEADER = 'x-confirm-code';
/** What the API answers when a code is needed (428, so the dashboard can ask and send again). */
export const STEP_UP_CODE = 'STEP_UP';

/** "code" (default): changes that reach every branch need a fresh two-step code. "off": they do not. */
export function confirmAllPolicy(env: Record<string, string | undefined> = process.env): 'code' | 'off' {
  return env.CONFIRM_ALL_BRANCHES === 'off' ? 'off' : 'code';
}

/**
 * SEC6. One phished admin, or one slip, must not reach all 101 screens in seconds: anything that
 * reaches every branch (a playlist assigned to All, its time slots, display hours for All, a
 * broadcast to All) needs a code from the admin's authenticator app entered now, not just a
 * signed-in session. Each confirmation is its own activity-log row.
 */
@Injectable()
export class StepUpService {
  constructor(
    private readonly twoFactor: TwoFactorService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Throws 428 (asks for the code) until the request carries a fresh, unused one. */
  async confirmAll(user: AuthUser, req: Request, what: string): Promise<void> {
    if (confirmAllPolicy() === 'off') return;
    const status = await this.twoFactor.status(user);
    if (!status.enabled) {
      throw new ForbiddenException('Changes that reach every branch need a code from your authenticator app. Turn on two-step sign-in first (Account page).');
    }
    const code = (req.get(CONFIRM_CODE_HEADER) ?? '').trim();
    if (!code) throw this.ask(`This reaches every branch (${what}). Enter a code from your authenticator app to go ahead.`);
    const how = await this.twoFactor.checkCode(user.id, code);
    if (!how) throw this.ask('That code is not right, or it was just used. Wait for the next code in the app and try again.');
    await this.audit.log({ userId: user.id, action: 'confirm.allBranches', entityType: 'User', entityId: user.id, details: { what, with: how }, ipAddress: req.ip });
  }

  /** The playlist is assigned to All, so changing or deleting it reaches every branch. */
  async playlistReachesAll(playlistId: string): Promise<boolean> {
    return (await this.prisma.assignment.count({ where: { playlistId, targetType: 'ALL' } })) > 0;
  }

  /** The time slot belongs to an All assignment. */
  async scheduleReachesAll(scheduleId: string): Promise<boolean> {
    const s = await this.prisma.schedule.findUnique({ where: { id: scheduleId }, select: { assignment: { select: { targetType: true } } } });
    return s?.assignment.targetType === 'ALL';
  }

  private ask(message: string) {
    return new HttpException({ statusCode: 428, code: STEP_UP_CODE, message }, HttpStatus.PRECONDITION_REQUIRED);
  }
}
