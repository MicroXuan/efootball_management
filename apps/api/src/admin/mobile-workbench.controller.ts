import { AllowWorkbench } from '../admin-auth/workbench-access.js';
import { Controller, Get, Header, Inject, Param, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { MobileActivitySchema, MobileOverviewSchema, MobilePlayerListSchema, MobilePlayerQuerySchema, ResourceIdSchema } from '@efm/contracts';
import type { z } from 'zod';
import { AdminAuthGuard } from '../admin-auth/admin-auth.guard.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { PrismaService } from '../database/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../storage/object-storage.js';
import { AdminScopeGuard } from './admin-scope.guard.js';
import { AdminError } from './admin.errors.js';
import { recentLeagueActivity } from './mobile-activity.js';

const id = new ZodValidationPipe(ResourceIdSchema);
const pageSize = 20;
const liveParticipant = { OR: [{ seasonEntryId: null }, { seasonEntry: { leagueTeam: { status: 'ACTIVE' as const } } }] };
const pending = { OR: [{ status: 'PENDING_REVIEW' as const }, { status: 'NO_BID' as const }], review: null };

@Controller('admin/leagues/:leagueId/mobile')
@UseGuards(AdminAuthGuard, AdminScopeGuard)
export class MobileWorkbenchController {
  constructor(@Inject(PrismaService) private readonly db: PrismaService, @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage) {}

  @AllowWorkbench()
  @Get('players')
  @Header('Cache-Control', 'private, no-store')
  async players(@Param('leagueId', id) leagueId: string,
    @Query(new ZodValidationPipe(MobilePlayerQuerySchema)) query: z.infer<typeof MobilePlayerQuerySchema>) {
    const contains = query.q.normalize('NFKC').replace(/[\\%_]/g, '\\$&');
    const rows = await this.db.leaguePlayerOwnership.findMany({
      where: {
        leagueId, status: 'ACTIVE', leagueTeam: { leagueId, status: 'ACTIVE' },
        ...(query.after ? { id: { gt: query.after } } : {}),
        OR: [
          { footballPlayer: { OR: [{ nameZh: { contains } }, { nameEn: { contains } }, { shortName: { contains } }] } },
          { currentPlayerCardId: query.q }, { currentPlayerCard: { externalId: query.q } }
        ]
      },
      select: {
        id: true, version: true, maxOverallSnapshot: true, salaryMinor: true,
        footballPlayer: { select: { nameZh: true, nameEn: true, shortName: true } },
        currentPlayerCard: { select: { id: true, externalId: true, cardName: true } },
        leagueTeam: { select: { id: true, teamNumber: true, name: true } }
      },
      orderBy: { id: 'asc' }, take: pageSize + 1
    });
    return MobilePlayerListSchema.parse({
      items: rows.slice(0, pageSize).map(({ leagueTeam: t, footballPlayer: p, currentPlayerCard: card, ...o }) => ({
        ownershipId: o.id, version: o.version, teamId: t.id, teamNumber: t.teamNumber, teamName: t.name,
        playerName: p.nameZh ?? p.nameEn ?? p.shortName ?? '未命名球员',
        cardId: card.id, externalId: card.externalId, cardName: card.cardName,
        overall: o.maxOverallSnapshot, salaryMinor: o.salaryMinor
      })),
      nextCursor: rows.length > pageSize ? rows[pageSize - 1]!.id : null
    });
  }

  @AllowWorkbench()
  @Get('activity')
  @Header('Cache-Control', 'private, no-store')
  async activity(@Param('leagueId', id) leagueId: string) {
    return MobileActivitySchema.parse(await recentLeagueActivity(this.db, leagueId));
  }

  @AllowWorkbench()
  @Get('overview')
  @Header('Cache-Control', 'private, no-store')
  async overview(@Param('leagueId', id) leagueId: string, @Query('seasonId', id) seasonId: string) {
    const season = await this.db.leagueSeason.findFirst({ where: { id: seasonId, leagueId }, select: { id: true } });
    if (!season) throw new AdminError('SEASON_NOT_FOUND', 'Season not found in league', 404);
    const now = new Date();
    const [window, auctions, disputes] = await Promise.all([
      this.db.transferWindow.findFirst({
        where: { seasonId, allowTransfer: true, endsAt: { gt: now } }, orderBy: { startsAt: 'asc' },
        select: { name: true, startsAt: true, endsAt: true }
      }),
      this.db.playerAuctionBatch.findMany({
        where: { leagueId, OR: [{ status: 'RECOVERY_REQUIRED' }, { lots: { some: pending } }] },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        select: { id: true, name: true, status: true, lots: {
          where: pending, orderBy: { displayOrder: 'asc' }, select: { id: true, playerNameSnapshot: true, displayOrder: true }
        } }
      }),
      this.db.matchResultDispute.findMany({
        where: { activeKey: { not: null }, status: { in: ['READY_FOR_REVIEW', 'EVIDENCE_COLLECTION'] },
          match: { stage: { status: 'PUBLISHED', competition: { seasonId, status: { in: ['IN_PROGRESS', 'COMPLETED'] } } },
            homeParticipant: liveParticipant, awayParticipant: liveParticipant } },
        orderBy: { evidenceDeadlineAt: 'asc' },
        select: { matchId: true, status: true, evidenceDeadlineAt: true,
          triggerResultVersion: { select: { homeScore: true, awayScore: true, submissionSide: true } },
          evidence: { where: { status: 'ACTIVE' }, select: { id: true, role: true } } }
      })
    ]);
    return MobileOverviewSchema.parse({
      seasonId, asOf: now.toISOString(),
      window: window && { name: window.name, startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString() },
      auctions: auctions.map(batch => ({
        id: batch.id, name: batch.name, recovery: batch.status === 'RECOVERY_REQUIRED',
        pending: batch.lots.map(l => ({ id: l.id, name: l.playerNameSnapshot, order: l.displayOrder }))
      })),
      disputes: disputes.map(d => ({
        matchId: d.matchId, ready: d.status === 'READY_FOR_REVIEW' || d.evidenceDeadlineAt <= now,
        deadline: d.evidenceDeadlineAt.toISOString(), homeScore: d.triggerResultVersion.homeScore,
        awayScore: d.triggerResultVersion.awayScore, submittedBy: d.triggerResultVersion.submissionSide, evidence: d.evidence
      }))
    });
  }

  // Expose only verified image bytes from an open dispute. Never return storage keys or uploader identities.
  @AllowWorkbench()
  @Get('result-evidence/objects/:evidenceId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async evidence(@Param('leagueId', id) leagueId: string, @Param('evidenceId', id) evidenceId: string) {
    const row = await this.db.matchResultEvidence.findFirst({
      where: { id: evidenceId, status: 'ACTIVE', dispute: { activeKey: { not: null }, status: { in: ['READY_FOR_REVIEW', 'EVIDENCE_COLLECTION'] },
        match: { stage: { status: 'PUBLISHED', competition: { status: { in: ['IN_PROGRESS', 'COMPLETED'] }, season: { leagueId } } },
          homeParticipant: liveParticipant, awayParticipant: liveParticipant } } },
      select: { objectKey: true, checksumSha256: true, matchId: true, dispute: { select: { matchId: true } } }
    });
    const missing = () => new AdminError('EVIDENCE_NOT_FOUND', 'Evidence unavailable', 404);
    if (!row || row.dispute?.matchId !== row.matchId) throw missing();
    const file = await this.storage.inspect?.(row.objectKey);
    if (!file?.buffer || file.checksumSha256 !== row.checksumSha256 || !['image/jpeg','image/png','image/webp'].includes(file.mimeType)) throw missing();
    return new StreamableFile(file.buffer, { type: file.mimeType, length: file.size, disposition: 'inline' });
  }
}
