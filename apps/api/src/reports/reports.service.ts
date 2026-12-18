import { BadRequestException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { MAX_REPORT_DAYS, PLAYLOG_KEEP_DAYS, type PlayReport } from '@darpan/shared';
import { Prisma } from '../generated/prisma/client';
import type { AuthUser } from '../auth/auth.types';
import { isHeadOffice, screenScopeSql } from '../auth/scope';
import { PrismaService } from '../prisma/prisma.service';
import type { PlayLogEntryDto, PlayReportQueryDto } from './reports.dto';
import { buildXlsx, type Cell } from './xlsx';

const IST_STAMP = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
const minutes = (ms: number | bigint) => Math.round(Number(ms) / 6_000) / 10;

const DAY_MS = 86_400_000;
/** A TV clock may run a little ahead; anything further in the future is a broken clock. */
const FUTURE_SLACK_MS = 10 * 60_000;
/** Shorter than this is a skip (failed file, playlist switch), not a play. */
const MIN_PLAY_MS = 1_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const MAX_EXPORT_ROWS = 200_000;

type Filter = { from: string; to: string; branchId?: string; screenId?: string; mediaId?: string };

/**
 * Proof of play. TVs upload what they showed; each new row also bumps a per-day total
 * (PlayDaily) in the same statement, so reports never scan the raw log.
 */
@Injectable()
export class ReportsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReportsService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.prune(), PRUNE_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- From the TVs ----

  async ingest(screenId: string, entries: PlayLogEntryDto[]): Promise<{ accepted: number; skipped: number }> {
    const now = Date.now();
    const oldest = now - PLAYLOG_KEEP_DAYS * DAY_MS;
    const sane = entries.filter((e) => {
      const t = Date.parse(e.startedAt);
      return t >= oldest && t <= now + FUTURE_SLACK_MS && e.durationMs >= MIN_PLAY_MS;
    });
    // Ads deleted since the TV played them can no longer be linked; drop those.
    const ids = [...new Set(sane.map((e) => e.mediaId))];
    const known = new Set(ids.length ? (await this.prisma.media.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((m) => m.id) : []);
    const rows = sane.filter((e) => known.has(e.mediaId));
    if (!rows.length) return { accepted: 0, skipped: entries.length };

    const screen = await this.prisma.screen.findUnique({ where: { id: screenId }, select: { name: true, branch: { select: { name: true } } } });
    const screenName = screen?.name ?? 'Unnamed screen';
    const branchName = screen?.branch?.name ?? null;

    const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>`
      WITH input AS (
        SELECT * FROM unnest(
          ${rows.map((r) => r.mediaId)}::uuid[],
          ${rows.map((r) => new Date(r.startedAt).toISOString())}::timestamptz[],
          ${rows.map((r) => r.durationMs)}::int[],
          ${rows.map((r) => r.clockUncertain === true)}::boolean[],
          ${rows.map((r) => r.playId ?? null)}::uuid[]
        ) AS t("mediaId", "startedAt", "durationMs", "clockUncertain", "playId")
      ), ins AS (
        INSERT INTO "PlayLog" ("screenId", "mediaId", "startedAt", "durationMs", "clockUncertain", "playId")
        SELECT ${screenId}::uuid, "mediaId", "startedAt" AT TIME ZONE 'UTC', "durationMs", "clockUncertain", "playId" FROM input
        -- Either key: the same screen, ad and start, or the same play id (a resend with a corrected time).
        ON CONFLICT DO NOTHING
        RETURNING "mediaId", "startedAt", "durationMs", "clockUncertain"
      ), daily AS (
        INSERT INTO "PlayDaily" ("day", "screenId", "mediaId", "screenName", "branchName", "mediaName", "plays", "durationMs", "uncertainPlays", "updatedAt")
        SELECT (ins."startedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date, ${screenId}::uuid, ins."mediaId",
               ${screenName}, ${branchName}, m."displayName", count(*)::int, sum(ins."durationMs")::bigint,
               (count(*) FILTER (WHERE ins."clockUncertain"))::int, now()
        FROM ins JOIN "Media" m ON m."id" = ins."mediaId"
        GROUP BY 1, ins."mediaId", m."displayName"
        ON CONFLICT ("day", "screenId", "mediaId") DO UPDATE SET
          "plays" = "PlayDaily"."plays" + EXCLUDED."plays",
          "durationMs" = "PlayDaily"."durationMs" + EXCLUDED."durationMs",
          "uncertainPlays" = "PlayDaily"."uncertainPlays" + EXCLUDED."uncertainPlays",
          "screenName" = EXCLUDED."screenName",
          "branchName" = EXCLUDED."branchName",
          "mediaName" = EXCLUDED."mediaName",
          "updatedAt" = now()
      )
      SELECT count(*)::int AS n FROM ins`;
    // Re-sent batches (the TV did not hear our reply) land here as already-recorded rows.
    return { accepted: n, skipped: entries.length - n };
  }

  /** Raw rows only back the de-duplication; daily totals are kept for good. */
  async prune(): Promise<void> {
    try {
      const { count } = await this.prisma.playLog.deleteMany({ where: { startedAt: { lt: new Date(Date.now() - PLAYLOG_KEEP_DAYS * DAY_MS) } } });
      if (count) this.logger.log(`Pruned ${count} play logs older than ${PLAYLOG_KEEP_DAYS} days`);
    } catch (err) {
      this.logger.error('Play log prune failed', err as Error);
    }
  }

  // ---- Reports ----

  async report(q: PlayReportQueryDto, user: AuthUser): Promise<PlayReport> {
    const where = this.where(q, user);
    const [byMedia, byScreen, byDay] = await Promise.all([
      this.prisma.$queryRaw<{ mediaId: string | null; name: string; plays: number; durationMs: bigint; screens: number }[]>`
        SELECT d."mediaId", COALESCE(m."displayName", max(d."mediaName")) AS name,
               sum(d."plays")::int AS plays, sum(d."durationMs")::bigint AS "durationMs",
               count(DISTINCT COALESCE(d."screenId"::text, d."screenName"))::int AS screens
        FROM "PlayDaily" d
        LEFT JOIN "Media" m ON m."id" = d."mediaId"
        LEFT JOIN "Screen" s ON s."id" = d."screenId"
        WHERE ${where}
        GROUP BY d."mediaId", m."displayName", CASE WHEN d."mediaId" IS NULL THEN d."mediaName" END
        ORDER BY plays DESC, name`,
      this.prisma.$queryRaw<{ screenId: string | null; name: string; branch: string | null; plays: number; durationMs: bigint; ads: number }[]>`
        SELECT d."screenId", COALESCE(s."name", max(d."screenName")) AS name, COALESCE(b."name", max(d."branchName")) AS branch,
               sum(d."plays")::int AS plays, sum(d."durationMs")::bigint AS "durationMs",
               count(DISTINCT COALESCE(d."mediaId"::text, d."mediaName"))::int AS ads
        FROM "PlayDaily" d
        LEFT JOIN "Screen" s ON s."id" = d."screenId"
        LEFT JOIN "Branch" b ON b."id" = s."branchId"
        WHERE ${where}
        GROUP BY d."screenId", s."name", b."name", CASE WHEN d."screenId" IS NULL THEN d."screenName" END
        ORDER BY branch NULLS LAST, name`,
      this.prisma.$queryRaw<{ day: string; plays: number; durationMs: bigint; uncertain: number }[]>`
        SELECT to_char(d."day", 'YYYY-MM-DD') AS day, sum(d."plays")::int AS plays, sum(d."durationMs")::bigint AS "durationMs",
               sum(d."uncertainPlays")::int AS uncertain
        FROM "PlayDaily" d
        LEFT JOIN "Screen" s ON s."id" = d."screenId"
        WHERE ${where}
        GROUP BY d."day"
        ORDER BY d."day"`,
    ]);
    const plays = byMedia.reduce((a, r) => a + r.plays, 0);
    const durationMs = byMedia.reduce((a, r) => a + Number(r.durationMs), 0);
    return {
      from: q.from,
      to: q.to,
      totals: { plays, durationMs, screens: byScreen.length, ads: byMedia.length, uncertainPlays: byDay.reduce((a, r) => a + r.uncertain, 0) },
      byMedia: byMedia.map((r) => ({ ...r, durationMs: Number(r.durationMs) })),
      byScreen: byScreen.map((r) => ({ ...r, durationMs: Number(r.durationMs) })),
      byDay: byDay.map((r) => ({ day: r.day, plays: r.plays, durationMs: Number(r.durationMs) })),
    };
  }

  /** One row per day, screen and ad. UTF-8 with a BOM so Excel shows Gujarati names correctly. */
  async exportCsv(q: PlayReportQueryDto, user: AuthUser): Promise<string> {
    const rows = await this.detail(q, user);
    const lines = [['Date', 'Branch', 'Screen', 'Ad', 'Plays', 'Minutes on screen', 'Plays with TV clock not set'].join(',')];
    for (const r of rows) {
      lines.push(
        [r.day, r.branch ?? '', r.screen, r.ad, String(r.plays), (Number(r.durationMs) / 60_000).toFixed(1), String(r.uncertain)].map(csvCell).join(','),
      );
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  /**
   * The same report as a formatted Excel workbook: a summary sheet (period, filters, totals), then
   * by ad, by screen, by day, and every row (day, screen, ad).
   */
  async exportXlsx(q: PlayReportQueryDto, user: AuthUser, now = new Date()): Promise<Buffer> {
    const [report, rows, filters] = await Promise.all([this.report(q, user), this.detail(q, user), this.filterNames(q)]);
    const t = report.totals;
    const summary: Cell[][] = [
      [{ v: 'KDCC Darpan: proof of play', s: 'title' }],
      [],
      [{ v: 'Period', s: 'bold' }, q.from === q.to ? q.from : `${q.from} to ${q.to}`],
      ...filters.map((f): Cell[] => [{ v: f[0], s: 'bold' }, f[1]]),
      [{ v: 'Made', s: 'bold' }, `${IST_STAMP.format(now)} (India time) by ${user.name}`],
      [],
      [{ v: 'Plays', s: 'bold' }, t.plays],
      [{ v: 'Hours on screen', s: 'bold' }, { v: Math.round(t.durationMs / 360_000) / 10, s: 'dec' }],
      [{ v: 'Screens', s: 'bold' }, t.screens],
      [{ v: 'Ads', s: 'bold' }, t.ads],
      [{ v: 'Plays with TV clock not set', s: 'bold' }, t.uncertainPlays],
    ];
    if (t.uncertainPlays) summary.push([], ['Plays with the TV clock not set were recorded after a power cut, before the internet came back: counted, but their time of day may be off.']);
    if (rows.length >= MAX_EXPORT_ROWS) summary.push([], [`Only the first ${MAX_EXPORT_ROWS.toLocaleString('en-IN')} detail rows are included. Pick a shorter period for all of them.`]);
    return buildXlsx([
      { name: 'Summary', widths: [30, 60], rows: summary },
      {
        name: 'By ad',
        header: true,
        widths: [44, 10, 18, 10],
        rows: [['Ad', 'Plays', 'Minutes on screen', 'Screens'], ...report.byMedia.map((r): Cell[] => [r.name, r.plays, { v: minutes(r.durationMs), s: 'dec' }, r.screens])],
      },
      {
        name: 'By screen',
        header: true,
        widths: [24, 30, 10, 18, 8],
        rows: [
          ['Branch', 'Screen', 'Plays', 'Minutes on screen', 'Ads'],
          ...report.byScreen.map((r): Cell[] => [r.branch ?? '', r.name, r.plays, { v: minutes(r.durationMs), s: 'dec' }, r.ads]),
        ],
      },
      {
        name: 'By day',
        header: true,
        widths: [12, 10, 18],
        rows: [['Date', 'Plays', 'Minutes on screen'], ...report.byDay.map((r): Cell[] => [r.day, r.plays, { v: minutes(r.durationMs), s: 'dec' }])],
      },
      {
        name: 'Every play day',
        header: true,
        widths: [12, 24, 30, 44, 8, 18, 14],
        rows: [
          ['Date', 'Branch', 'Screen', 'Ad', 'Plays', 'Minutes on screen', 'Clock not set'],
          ...rows.map((r): Cell[] => [r.day, r.branch ?? '', r.screen, r.ad, r.plays, { v: minutes(r.durationMs), s: 'dec' }, r.uncertain]),
        ],
      },
    ]);
  }

  /** The filters in words, for the summary sheet. */
  private async filterNames(q: PlayReportQueryDto): Promise<[string, string][]> {
    const out: [string, string][] = [];
    if (q.branchId) out.push(['Branch', (await this.prisma.branch.findUnique({ where: { id: q.branchId }, select: { name: true } }))?.name ?? 'Removed branch']);
    if (q.screenId) out.push(['Screen', (await this.prisma.screen.findUnique({ where: { id: q.screenId }, select: { name: true } }))?.name ?? 'Removed screen']);
    if (q.mediaId) out.push(['Ad', (await this.prisma.media.findUnique({ where: { id: q.mediaId }, select: { displayName: true } }))?.displayName ?? 'Removed ad']);
    if (!out.length) out.push(['Showing', 'All screens and ads']);
    return out;
  }

  private detail(q: PlayReportQueryDto, user: AuthUser) {
    return this.prisma.$queryRaw<{ day: string; branch: string | null; screen: string; ad: string; plays: number; durationMs: bigint; uncertain: number }[]>`
      SELECT to_char(d."day", 'YYYY-MM-DD') AS day, COALESCE(b."name", d."branchName") AS branch,
             COALESCE(s."name", d."screenName") AS screen, COALESCE(m."displayName", d."mediaName") AS ad,
             d."plays", d."durationMs", d."uncertainPlays" AS uncertain
      FROM "PlayDaily" d
      LEFT JOIN "Screen" s ON s."id" = d."screenId"
      LEFT JOIN "Branch" b ON b."id" = s."branchId"
      LEFT JOIN "Media" m ON m."id" = d."mediaId"
      WHERE ${this.where(q, user)}
      ORDER BY d."day", branch NULLS LAST, screen, ad
      LIMIT ${MAX_EXPORT_ROWS}`;
  }

  private where(q: Filter, user: AuthUser): Prisma.Sql {
    const from = Date.parse(`${q.from}T00:00:00Z`);
    const to = Date.parse(`${q.to}T00:00:00Z`);
    if (Number.isNaN(from) || Number.isNaN(to)) throw new BadRequestException('Not a real date');
    if (to < from) throw new BadRequestException('The end date is before the start date');
    if ((to - from) / DAY_MS + 1 > MAX_REPORT_DAYS) throw new BadRequestException(`A report can cover at most ${MAX_REPORT_DAYS} days`);
    const parts = [Prisma.sql`d."day" BETWEEN ${q.from}::date AND ${q.to}::date`];
    if (q.screenId) parts.push(Prisma.sql`d."screenId" = ${q.screenId}::uuid`);
    if (q.mediaId) parts.push(Prisma.sql`d."mediaId" = ${q.mediaId}::uuid`);
    if (q.branchId) parts.push(Prisma.sql`s."branchId" = ${q.branchId}::uuid`);
    if (!isHeadOffice(user)) parts.push(screenScopeSql(user, 's'));
    return Prisma.join(parts, ' AND ');
  }
}

/** Quotes a CSV cell, and stops Excel from reading a name like "=SUM(...)" as a formula. */
function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
