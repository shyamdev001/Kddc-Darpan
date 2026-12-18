import { BadGatewayException, BadRequestException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  ONLINE_WINDOW_MS,
  SUMMARY_EXPIRY_DAYS,
  SUMMARY_LOW_STORAGE_MB,
  hoursOn,
  type AlertEntry,
  type AlertSettingsValue,
  type AlertsResponse,
} from '@darpan/shared';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { isHeadOffice, screenScope } from '../auth/scope';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { PlaylistResolver } from '../screens/playlist-resolver.service';
import type { UpdateAlertSettingsDto } from './alert.dto';

const CHECK_EVERY_MS = 60_000;
const RECENT_DAYS = 7;
/** An alert closes only once its screen has stayed back this long (docs/AUDIT.md, OF13). */
export const STEADY_BACK_MS = 10 * 60_000;
/** At most one "offline" email per screen in this time; a later drop waits for it to pass. */
export const EMAIL_GAP_MS = 60 * 60_000;

const IST_TIME = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
const IST_DAY_TIME = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
const IST_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }); // yyyy-mm-dd
const IST_HHMM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); // 09:30
const IST_DAY = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
/** In the daily summary, a screen silent this long is listed apart: it was not just switched off for the night. */
const SILENT_LONG_MS = 24 * 3_600_000;

const alertInclude = { screen: { select: { id: true, name: true, branch: { select: { name: true } } } } } as const;

const NO_BRANCH = 'No branch';

interface Line {
  name: string;
  branch: string;
}

/** Lines grouped by branch, branches in alphabetical order. */
function byBranch<T extends Line>(lines: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const l of lines) groups.set(l.branch, [...(groups.get(l.branch) ?? []), l]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function duration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/**
 * Watches for TVs that stop checking in and emails a digest.
 *
 * A screen is only reported while it should be on: inside its display hours, or for screens
 * without hours, inside the alert window. A branch TV switched off at 6 pm is not news; one that
 * did not come on at 10 am is. Every stretch offline is kept (ScreenAlert) for the dashboard.
 */
@Injectable()
export class AlertsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AlertsService.name);
  private readonly startedAt = Date.now();
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PlaylistResolver,
    private readonly mail: MailService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- Settings ----

  async settings(): Promise<AlertSettingsValue> {
    const row = (await this.prisma.alertSettings.findUnique({ where: { id: 1 } })) ?? (await this.prisma.alertSettings.create({ data: { id: 1 } }));
    return {
      enabled: row.enabled,
      offlineAfterMin: row.offlineAfterMin,
      recipients: row.recipients,
      window: { days: row.daysOfWeek, on: row.onTime, off: row.offTime, closedSaturdays: row.closedSaturdays },
      dailySummary: { enabled: row.dailySummary, at: row.dailySummaryAt },
    };
  }

  async updateSettings(dto: UpdateAlertSettingsDto, user: AuthUser, ip?: string): Promise<AlertsResponse> {
    if (dto.window.on === dto.window.off) throw new BadRequestException('The alert window starts and ends at the same time');
    const data = {
      enabled: dto.enabled,
      offlineAfterMin: dto.offlineAfterMin,
      recipients: dto.recipients,
      daysOfWeek: [...new Set(dto.window.days)].sort((a, b) => a - b),
      onTime: dto.window.on,
      offTime: dto.window.off,
      closedSaturdays: [...new Set(dto.window.closedSaturdays)].sort((a, b) => a - b),
      dailySummary: dto.dailySummary.enabled,
      dailySummaryAt: dto.dailySummary.at,
    };
    await this.prisma.alertSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await this.audit.log({ userId: user.id, action: 'alert_settings.update', entityType: 'AlertSettings', entityId: '1', details: data, ipAddress: ip });
    return this.overview(user);
  }

  // ---- Dashboard ----

  async overview(user: AuthUser): Promise<AlertsResponse> {
    const scope = { screen: screenScope(user) };
    const since = new Date(Date.now() - RECENT_DAYS * 86_400_000);
    const [open, recent, settings] = await Promise.all([
      this.prisma.screenAlert.findMany({ where: { resolvedAt: null, ...scope }, include: alertInclude, orderBy: { offlineSince: 'asc' } }),
      this.prisma.screenAlert.findMany({ where: { resolvedAt: { gte: since }, ...scope }, include: alertInclude, orderBy: { resolvedAt: 'desc' }, take: 50 }),
      this.settings(),
    ]);
    const entry = (a: (typeof open)[number]): AlertEntry => ({
      id: a.id,
      screen: { id: a.screen.id, name: a.screen.name ?? 'Unnamed screen' },
      branch: a.screen.branch?.name ?? null,
      offlineSince: a.offlineSince.toISOString(),
      notifiedAt: a.notifiedAt?.toISOString() ?? null,
      resolvedAt: a.resolvedAt?.toISOString() ?? null,
    });
    // Recipient addresses are head office's business.
    const shown = isHeadOffice(user) ? settings : { ...settings, recipients: [] };
    return { open: open.map(entry), recent: recent.map(entry), settings: shown, mailDriver: this.mail.driver };
  }

  async sendTest(user: AuthUser, ip?: string): Promise<{ sentTo: string[] }> {
    const { recipients } = await this.settings();
    if (!recipients.length) throw new BadRequestException('Add at least one email address first');
    try {
      await this.mail.send({
        to: recipients,
        subject: 'KDCC Darpan: test alert',
        text: `This is a test from KDCC Darpan, sent by ${user.name}. Offline alerts will arrive at this address.\n\n${this.link()}`,
      });
    } catch (err) {
      throw new BadGatewayException(`The mail server did not accept the email: ${(err as Error).message}`);
    }
    await this.audit.log({ userId: user.id, action: 'alert_settings.test_email', entityType: 'AlertSettings', entityId: '1', details: { recipients }, ipAddress: ip });
    return { sentTo: recipients };
  }

  // ---- The check (every minute) ----

  /** `now` and `skipGrace` exist for tests. */
  async check(now = new Date(), skipGrace = false): Promise<void> {
    if (this.running) return;
    // Right after a restart every TV looks silent until it reconnects; give them time.
    if (!skipGrace && Date.now() - this.startedAt < ONLINE_WINDOW_MS) return;
    this.running = true;
    try {
      await this.evaluate(now);
    } catch (err) {
      this.logger.error('Offline check failed', err as Error);
    }
    try {
      await this.dailySummaryDue(now);
    } catch (err) {
      this.logger.error('Daily summary failed', err as Error);
    } finally {
      this.running = false;
    }
  }

  private async evaluate(now: Date): Promise<void> {
    const settings = await this.settings();
    const cutoff = now.getTime() - settings.offlineAfterMin * 60_000;

    const screens = await this.prisma.screen.findMany({
      where: { status: { not: 'PENDING' } },
      select: {
        id: true,
        name: true,
        branchId: true,
        lastSeenAt: true,
        pairedAt: true,
        createdAt: true,
        branch: { select: { name: true, talukaId: true, taluka: { select: { regionId: true } } } },
      },
    });
    if (!screens.length) return;
    const open = new Map((await this.prisma.screenAlert.findMany({ where: { resolvedAt: null } })).map((a) => [a.screenId, a] as const));
    const hours = await this.resolver.hoursMany(screens);
    const shouldBeOn = (id: string) => hoursOn(hours.get(id)?.hours ?? settings.window, now);

    let toNotify: (Line & { alertId: string; screenId: string; lastSeen: Date })[] = [];
    const recovered: (Line & { offlineMs: number })[] = [];
    // Per branch: its screens, and how many are offline now (for "2 of 3 screens offline").
    const branches = new Map<string, { total: number; offline: number }>();
    const branchOf = (s: (typeof screens)[number]) => s.branch?.name ?? NO_BRANCH;

    for (const s of screens) {
      const lastSeen = s.lastSeenAt ?? s.pairedAt ?? s.createdAt;
      const offline = lastSeen.getTime() < cutoff;
      const alert = open.get(s.id);
      const name = s.name ?? 'Unnamed screen';
      const b = branches.get(branchOf(s)) ?? { total: 0, offline: 0 };
      b.total++;
      if (offline) b.offline++;
      branches.set(branchOf(s), b);

      if (offline) {
        let a = alert ?? (await this.prisma.screenAlert.create({ data: { screenId: s.id, offlineSince: lastSeen } }));
        // Dropped again before it was steady: the same outage goes on, no new email.
        if (a.backSince) a = await this.prisma.screenAlert.update({ where: { id: a.id }, data: { backSince: null } });
        if (!a.notifiedAt && settings.enabled && shouldBeOn(s.id)) {
          toNotify.push({ alertId: a.id, screenId: s.id, name, branch: branchOf(s), lastSeen });
        }
      } else if (alert) {
        if (!alert.notifiedAt) {
          // Nobody was told: nothing to wait for.
          await this.prisma.screenAlert.update({ where: { id: alert.id }, data: { resolvedAt: now, backSince: null } });
        } else if (!alert.backSince) {
          await this.prisma.screenAlert.update({ where: { id: alert.id }, data: { backSince: now } });
        } else if (now.getTime() - alert.backSince.getTime() >= STEADY_BACK_MS) {
          await this.prisma.screenAlert.update({ where: { id: alert.id }, data: { resolvedAt: alert.backSince } });
          recovered.push({ name, branch: branchOf(s), offlineMs: alert.backSince.getTime() - alert.offlineSince.getTime() });
        }
      }
    }

    // A screen emailed about in the last hour waits: a TV that keeps dropping is one email an hour.
    if (toNotify.length) {
      const recent = await this.prisma.screenAlert.findMany({
        where: { screenId: { in: toNotify.map((n) => n.screenId) }, notifiedAt: { gt: new Date(now.getTime() - EMAIL_GAP_MS) } },
        select: { screenId: true },
      });
      const wait = new Set(recent.map((r) => r.screenId));
      toNotify = toNotify.filter((n) => !wait.has(n.screenId));
    }

    if (!toNotify.length && !recovered.length) return;
    if (toNotify.length) {
      await this.prisma.screenAlert.updateMany({ where: { id: { in: toNotify.map((n) => n.alertId) } }, data: { notifiedAt: now } });
    }
    this.logger.log(`Offline check: ${toNotify.length} newly offline, ${recovered.length} back online`);
    if (!settings.enabled || !settings.recipients.length) return;

    try {
      await this.mail.send({ to: settings.recipients, ...this.digest(toNotify, recovered, screens.length, branches, now) });
    } catch (err) {
      // Not sent: mark these alerts un-emailed again, so the next check (a minute later) retries them.
      if (toNotify.length) {
        await this.prisma.screenAlert.updateMany({ where: { id: { in: toNotify.map((n) => n.alertId) } }, data: { notifiedAt: null } });
      }
      this.logger.error(`Alert email not sent, will retry: ${(err as Error).message}`);
    }
  }

  /** One email for the whole check, listed by branch: a branch whose internet is down is one heading. */
  private digest(
    offline: (Line & { lastSeen: Date })[],
    back: (Line & { offlineMs: number })[],
    total: number,
    branches: Map<string, { total: number; offline: number }>,
    now: Date,
  ): { subject: string; text: string } {
    const today = IST_DATE.format(now);
    const parts: string[] = [];
    if (offline.length) parts.push(`${offline.length} screen${offline.length === 1 ? '' : 's'} offline`);
    if (back.length) parts.push(`${back.length} back online`);

    const lines: string[] = [];
    // Many at once usually means the server or the head-office internet, not the branches.
    const mass = offline.length >= 5 && offline.length >= total / 2;
    if (mass) lines.push(`${offline.length} of ${total} screens went quiet together. Check the server and its internet connection first.`, '');
    if (offline.length) {
      lines.push('Not checking in:');
      for (const [branch, list] of byBranch(offline)) {
        const b = branches.get(branch);
        lines.push(b ? `  ${branch}: ${b.offline} of ${b.total} screen${b.total === 1 ? '' : 's'} offline` : `  ${branch}`);
        for (const n of list) {
          const fmt = IST_DATE.format(n.lastSeen) === today ? IST_TIME : IST_DAY_TIME;
          lines.push(`    - ${n.name}, last heard ${fmt.format(n.lastSeen)}`);
        }
      }
      lines.push('');
    }
    if (back.length) {
      lines.push('Back online:');
      for (const [branch, list] of byBranch(back)) {
        lines.push(`  ${branch}`);
        for (const n of list) lines.push(`    - ${n.name}, was offline ${duration(n.offlineMs)}`);
      }
      lines.push('');
    }
    lines.push(`See all alerts: ${this.link()}`);
    return { subject: `KDCC Darpan: ${parts.join(', ')}${mass ? ' (check the server)' : ''}`, text: lines.join('\n') };
  }

  // ---- Daily summary (once a day, at the set India time) ----

  /** Sends today's summary if it is time and it has not gone yet. True if it was sent now. */
  async dailySummaryDue(now = new Date()): Promise<boolean> {
    const row = await this.prisma.alertSettings.findUnique({ where: { id: 1 } });
    if (!row?.dailySummary || !row.recipients.length) return false;
    const today = IST_DATE.format(now);
    if (row.lastSummaryOn === today || IST_HHMM.format(now) < row.dailySummaryAt) return false;
    // Claim today's summary first, so two checks (or two servers) never send it twice.
    const claimed = await this.prisma.alertSettings.updateMany({
      where: { id: 1, OR: [{ lastSummaryOn: null }, { lastSummaryOn: { not: today } }] },
      data: { lastSummaryOn: today },
    });
    if (claimed.count !== 1) return false;
    try {
      await this.mail.send({ to: row.recipients, ...(await this.dailySummary(now)) });
      return true;
    } catch (err) {
      // Give the claim back: the next check, a minute later, tries again.
      await this.prisma.alertSettings.update({ where: { id: 1 }, data: { lastSummaryOn: row.lastSummaryOn } });
      this.logger.error(`Daily summary not sent, will retry: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * The summary text. A screen is "offline" only while it should be on (as for alerts), and one
   * silent for over a day is listed apart, so a morning summary is not a list of TVs still asleep.
   */
  async dailySummary(now = new Date()): Promise<{ subject: string; text: string }> {
    const settings = await this.settings();
    const cutoff = now.getTime() - settings.offlineAfterMin * 60_000;
    const screens = await this.prisma.screen.findMany({
      where: { status: { not: 'PENDING' } },
      select: {
        id: true,
        name: true,
        branchId: true,
        lastSeenAt: true,
        pairedAt: true,
        createdAt: true,
        storageFreeMb: true,
        downloadError: true,
        branch: { select: { name: true, talukaId: true, taluka: { select: { regionId: true } } } },
      },
    });
    const hours = await this.resolver.hoursMany(screens);
    const line = (s: (typeof screens)[number]) => ({ name: s.name ?? 'Unnamed screen', branch: s.branch?.name ?? NO_BRANCH });
    const seen = (s: (typeof screens)[number]) => s.lastSeenAt ?? s.pairedAt ?? s.createdAt;

    const silent = screens.filter((s) => now.getTime() - seen(s).getTime() >= SILENT_LONG_MS);
    const silentIds = new Set(silent.map((s) => s.id));
    const offline = screens.filter(
      (s) => !silentIds.has(s.id) && seen(s).getTime() < cutoff && hoursOn(hours.get(s.id)?.hours ?? settings.window, now),
    );
    const lowStorage = screens.filter((s) => s.storageFreeMb !== null && s.storageFreeMb < SUMMARY_LOW_STORAGE_MB);
    const troubled = screens.filter((s) => s.downloadError && !silentIds.has(s.id));
    const expiring = await this.prisma.media.findMany({
      where: { status: 'READY', endDate: { gte: now, lt: new Date(now.getTime() + SUMMARY_EXPIRY_DAYS * 86_400_000) } },
      select: { displayName: true, endDate: true },
      orderBy: { endDate: 'asc' },
    });

    const lines: string[] = [`Good morning. KDCC Darpan on ${IST_DAY.format(now)}: ${screens.length} screen${screens.length === 1 ? '' : 's'} paired.`, ''];
    const list = (title: string, items: (Line & { note: string })[]) => {
      if (!items.length) return;
      lines.push(`${title} (${items.length}):`);
      for (const [branch, group] of byBranch(items)) {
        lines.push(`  ${branch}`);
        for (const i of group) lines.push(`    - ${i.name}${i.note}`);
      }
      lines.push('');
    };
    list('Offline now, should be on', offline.map((s) => ({ ...line(s), note: `, last heard ${IST_TIME.format(seen(s))}` })));
    list('Not heard from for more than a day', silent.map((s) => ({ ...line(s), note: `, last heard ${IST_DAY_TIME.format(seen(s))}` })));
    list('Download problems', troubled.map((s) => ({ ...line(s), note: `: ${s.downloadError}` })));
    list('Low on storage', lowStorage.map((s) => ({ ...line(s), note: `, ${s.storageFreeMb} MB free` })));
    if (expiring.length) {
      lines.push(`Ads ending in the next ${SUMMARY_EXPIRY_DAYS} days (${expiring.length}):`);
      for (const m of expiring) lines.push(`  - ${m.displayName}, last day ${IST_DAY.format(new Date(m.endDate!.getTime() - 1))}`);
      lines.push('');
    }

    const parts: string[] = [];
    if (offline.length) parts.push(`${offline.length} offline`);
    if (silent.length) parts.push(`${silent.length} silent over a day`);
    if (troubled.length) parts.push(`${troubled.length} with download problems`);
    if (lowStorage.length) parts.push(`${lowStorage.length} low on storage`);
    if (expiring.length) parts.push(`${expiring.length} ad${expiring.length === 1 ? '' : 's'} ending soon`);
    if (!parts.length) lines.push('All clear: every screen that should be on is checking in, and nothing needs attention.', '');
    lines.push(`Dashboard: ${this.link().replace(/\/alerts$/, '')}`);
    return { subject: `KDCC Darpan daily summary: ${parts.length ? parts.join(', ') : 'all clear'}`, text: lines.join('\n') };
  }

  private link(): string {
    return `${(process.env.WEB_ORIGIN ?? 'http://localhost:3000').replace(/\/$/, '')}/alerts`;
  }
}
