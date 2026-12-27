import { Inject, Injectable, Optional } from '@nestjs/common';
import type {
  CompetitionMatchResponse,
  CreateStageMatchRequest,
  GenerateStageScheduleRequest,
  PublishStageScheduleRequest
} from '@efm/contracts';
import { AdminMutationReceiptService } from '../admin/admin-mutation-receipt.service.js';
import { AuditLogService } from '../admin/audit-log.service.js';
import type { CompetitionStage, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { CompetitionError, assertExpectedVersion } from './competition.errors.js';
import type { CompetitionTransaction } from './competition.types.js';
import type { generateRoundRobin } from './domain/round-robin.js';
import { MutationReceiptService } from './mutation-receipt.service.js';
import { LeagueVisibilityService } from '../league-visibility/league-visibility.service.js';
import { SeasonPlayingRosterService } from './season-playing-roster.service.js';
import { SeasonRosterReadinessService } from './season-roster-readiness.service.js';

export type PublishScheduleInput = {
  expectedCompetitionVersion: number;
  expectedStageVersion: number;
};

export type ScheduleGenerator = typeof generateRoundRobin;
export const SCHEDULE_GENERATOR = Symbol('SCHEDULE_GENERATOR');

type MatchRecord = Prisma.CompetitionMatchGetPayload<{
  include: {
    stage: true;
    homeParticipant: { include: { seasonEntry: { include: { leagueTeam: true; owner: true } } } };
    awayParticipant: { include: { seasonEntry: { include: { leagueTeam: true; owner: true } } } };
    officialResultVersion: true;
  };
}>;

export type ScheduleMatch = CompetitionMatchResponse & { pairingKey: string; wechatMatchNo?: number | null };

export type SchedulePreview = {
  id: string;
  competitionId: string;
  status: CompetitionStage['status'];
  version: number;
  roundCount: number;
  matchCount: number;
  matches: ScheduleMatch[];
};

@Injectable()
export class SchedulesService {
  private readonly visibility: LeagueVisibilityService;
  private readonly playingRoster: SeasonPlayingRosterService;
  private readonly rosterReadiness: SeasonRosterReadinessService;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MutationReceiptService) private readonly receipts: MutationReceiptService,
    @Inject(SCHEDULE_GENERATOR) private readonly generator: ScheduleGenerator,
    @Optional() @Inject(AdminMutationReceiptService) private readonly adminReceipts?: AdminMutationReceiptService,
    @Optional() @Inject(AuditLogService) private readonly audit?: AuditLogService,
    @Optional() @Inject(LeagueVisibilityService) visibility?: LeagueVisibilityService,
    @Optional() @Inject(SeasonPlayingRosterService) playingRoster?: SeasonPlayingRosterService,
    @Optional() @Inject(SeasonRosterReadinessService) rosterReadiness?: SeasonRosterReadinessService
  ) {
    this.visibility = visibility ?? new LeagueVisibilityService(prisma);
    this.playingRoster = playingRoster ?? new SeasonPlayingRosterService(prisma);
    this.rosterReadiness = rosterReadiness ?? new SeasonRosterReadinessService(prisma);
  }

  async generateStage(
    actorAdminId: string,
    leagueId: string,
    stageId: string,
    input: GenerateStageScheduleRequest,
    key: string
  ): Promise<SchedulePreview> {
    const stageLeagueId = await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    if (stageLeagueId !== leagueId) throw this.visibility.notFound();
    const receipts = this.requireAdminReceipts();
    return receipts.execute(actorAdminId, `competition-stage.schedule.generate:${stageId}`, key, async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM competition_stages WHERE id = ${stageId} FOR UPDATE`;
      const stage = await transaction.competitionStage.findUnique({
        where: { id: stageId },
        include: {
          competition: { include: { season: true } },
          participants: {
            orderBy: [{ seed: 'asc' }, { id: 'asc' }],
            include: { participant: true }
          }
        }
      });
      this.assertManagedStage(stage, leagueId);
      if (stage.status !== 'DRAFT') {
        throw new CompetitionError('SCHEDULE_ALREADY_PUBLISHED', '赛程已发布，不能重新生成', 409);
      }
      assertExpectedVersion(stage.version, input.expectedStageVersion, 'Stage');
      const manualMatch = await transaction.competitionMatch.findFirst({
        where: { stageId, plannedAt: { not: null } }, select: { id: true }
      });
      if (manualMatch) {
        throw new CompetitionError('SCHEDULE_MANUAL_MATCHES_PRESENT', '当前组别已有手动安排的比赛，不能自动覆盖', 409);
      }
      const participantIds = stage.participants.map((membership) => membership.participant.id);
      const pairings = this.generator(participantIds);
      await transaction.competitionMatch.deleteMany({ where: { stageId } });
      if (pairings.length > 0) {
        await transaction.competitionMatch.createMany({
          data: pairings.map((pairing) => ({ stageId, ...pairing }))
        });
      }
      const updated = await transaction.competitionStage.updateMany({
        where: { id: stageId, status: 'DRAFT', version: input.expectedStageVersion },
        data: { version: { increment: 1 } }
      });
      if (updated.count !== 1) {
        throw new CompetitionError('VERSION_CONFLICT', '组别已被其他管理员修改，请刷新后重试', 409);
      }
      const preview = await this.readStagePreview(transaction, stageId);
      return { ...preview, version: input.expectedStageVersion + 1 };
    }, input);
  }

  async publishStage(
    actorAdminId: string,
    leagueId: string,
    stageId: string,
    input: PublishStageScheduleRequest,
    key: string
  ): Promise<SchedulePreview> {
    const stageLeagueId = await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    if (stageLeagueId !== leagueId) throw this.visibility.notFound();
    const receipts = this.requireAdminReceipts();
    return receipts.execute(actorAdminId, `competition-stage.schedule.publish:${stageId}`, key, async (transaction) => {
      await transaction.$queryRaw`
        SELECT stage.id
        FROM competition_stages stage
        JOIN competitions competition ON competition.id = stage.competition_id
        JOIN league_seasons season ON season.id = competition.season_id
        WHERE stage.id = ${stageId}
        FOR UPDATE
      `;
      const stage = await transaction.competitionStage.findUnique({
        where: { id: stageId },
        include: { competition: { include: { season: true } } }
      });
      this.assertManagedStage(stage, leagueId);
      if (stage.status !== 'DRAFT') {
        throw new CompetitionError('SCHEDULE_ALREADY_PUBLISHED', '赛程已经发布', 409);
      }
      assertExpectedVersion(stage.version, input.expectedStageVersion, 'Stage');
      const season = stage.competition.season!;
      if (season.version !== input.expectedSeasonVersion) {
        throw new CompetitionError('VERSION_CONFLICT', '赛季已被其他管理员修改，请刷新后重试', 409);
      }
      if (season.status !== 'READY' && season.status !== 'IN_PROGRESS') {
        throw new CompetitionError('SCHEDULE_PUBLISH_NOT_ALLOWED', '当前赛季状态不能发布赛程', 409);
      }
      if (season.status === 'READY') {
        const sibling = await transaction.leagueSeason.findFirst({
          where: { leagueId, status: 'IN_PROGRESS', id: { not: season.id } },
          select: { id: true }
        });
        if (sibling) {
          throw new CompetitionError('LEAGUE_SEASON_ALREADY_IN_PROGRESS', '该联赛已有进行中的赛季', 409);
        }
        await this.rosterReadiness.assertReady(transaction, season.id);
      }
      const stageUpdate = await transaction.competitionStage.updateMany({
        where: { id: stageId, status: 'DRAFT', version: input.expectedStageVersion },
        data: { status: 'PUBLISHED', publishedAt: new Date(), version: { increment: 1 } }
      });
      if (stageUpdate.count !== 1) {
        throw new CompetitionError('VERSION_CONFLICT', '组别已被其他管理员修改，请刷新后重试', 409);
      }
      await transaction.competition.updateMany({
        where: { id: stage.competitionId },
        data: { status: 'IN_PROGRESS', version: { increment: 1 } }
      });
      if (season.status === 'READY') {
        const seasonUpdate = await transaction.leagueSeason.updateMany({
          where: { id: season.id, status: 'READY', version: input.expectedSeasonVersion },
          data: { status: 'IN_PROGRESS', version: { increment: 1 } }
        });
        if (seasonUpdate.count !== 1) {
          throw new CompetitionError('VERSION_CONFLICT', '赛季已被其他管理员修改，请刷新后重试', 409);
        }
        await this.playingRoster.capture(transaction, season.id);
      }
      if (this.audit) {
        await this.audit.record(transaction, {
          actorAdminId,
          leagueId,
          action: 'admin.competition-stage.schedule.publish',
          resourceType: 'CompetitionStage',
          resourceId: stageId,
          metadata: { competitionId: stage.competitionId, seasonId: season.id }
        });
      }
      const preview = await this.readStagePreview(transaction, stageId);
      return { ...preview, status: 'PUBLISHED', version: input.expectedStageVersion + 1 };
    }, input);
  }

  async previewStage(stageId: string): Promise<SchedulePreview> {
    await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    return this.readStagePreview(this.prisma, stageId);
  }

  async seasonRosterReadiness(leagueId: string, seasonId: string) {
    await this.visibility.requireVisible({ type: 'LEAGUE', id: leagueId });
    const seasonLeagueId = await this.visibility.requireVisible({ type: 'SEASON', id: seasonId });
    if (seasonLeagueId !== leagueId) throw this.visibility.notFound();
    return this.rosterReadiness.preview(seasonId);
  }

  async previewStageForLeague(leagueId: string, stageId: string): Promise<SchedulePreview> {
    const stageLeagueId = await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    if (stageLeagueId !== leagueId) throw this.visibility.notFound();
    const preview = await this.readStagePreview(this.prisma, stageId);
    return this.withWechatMatchNumbers(preview);
  }

  async ensureStageWechatMatchNumbers(leagueId: string, stageId: string): Promise<SchedulePreview> {
    const preview = await this.previewStageForLeague(leagueId, stageId);
    if (preview.status !== 'PUBLISHED') throw new CompetitionError('SCHEDULE_NOT_PUBLISHED', '赛程发布后才能生成微信 M 编号', 409);
    const missing = preview.matches.filter((match) => !match.wechatMatchNo);
    if (missing.length) {
      await this.prisma.$transaction(async (tx) => {
        for (const match of missing) {
          await tx.wechatMatchReference.upsert({ where: { matchId: match.id }, create: { matchId: match.id }, update: {} });
        }
      });
    }
    return this.previewStageForLeague(leagueId, stageId);
  }

  private async withWechatMatchNumbers(preview: SchedulePreview): Promise<SchedulePreview> {
    if (!preview.matches.length) return preview;
    const refs = await this.prisma.wechatMatchReference.findMany({
      where: { matchId: { in: preview.matches.map((match) => match.id) } },
      select: { matchId: true, id: true }
    });
    const byMatch = new Map(refs.map((ref) => [ref.matchId, ref.id]));
    return { ...preview, matches: preview.matches.map((match) => ({ ...match, wechatMatchNo: byMatch.get(match.id) ?? null })) };
  }

  async stageParticipantsForLeague(leagueId: string, stageId: string) {
    const stageLeagueId = await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    if (stageLeagueId !== leagueId) throw this.visibility.notFound();
    const members = await this.prisma.stageParticipant.findMany({
      where: { stageId },
      include: { participant: { include: { seasonEntry: { include: { leagueTeam: true } } } } },
      orderBy: [{ seed: 'asc' }, { id: 'asc' }]
    });
    return members.map(({ participant }) => ({
      id: participant.id,
      displayName: participant.displayNameSnapshot,
      teamNumber: participant.seasonEntry?.teamNumberSnapshot ?? participant.seasonEntry?.leagueTeam.teamNumber ?? null,
      ownerDisplayName: participant.seasonEntry?.leagueTeam.ownerAlias ?? null,
      teamName: participant.seasonEntry?.teamNameSnapshot ?? participant.seasonEntry?.leagueTeam.name ?? null
    }));
  }

  async createStageMatch(actorAdminId: string, leagueId: string, stageId: string, input: CreateStageMatchRequest, key: string) {
    const stageLeagueId = await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    if (stageLeagueId !== leagueId) throw this.visibility.notFound();
    return this.requireAdminReceipts().execute(actorAdminId, `competition-stage.schedule.match.create:${stageId}`, key, async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM competition_stages WHERE id = ${stageId} FOR UPDATE`;
      const stage = await transaction.competitionStage.findUnique({
        where: { id: stageId },
        include: { competition: { include: { season: true } }, participants: true }
      });
      this.assertManagedStage(stage, leagueId);
      if (stage.competition.competitionType !== 'DIVISION_LEAGUE') {
        throw new CompetitionError('SCHEDULE_MANUAL_MATCH_NOT_ALLOWED', '当前组别不支持手动添加比赛', 409);
      }
      assertExpectedVersion(stage.version, input.expectedStageVersion, 'Stage');
      const participantIds = new Set(stage.participants.map(({ participantId }) => participantId));
      if (!participantIds.has(input.homeParticipantId) || !participantIds.has(input.awayParticipantId)
        || input.homeParticipantId === input.awayParticipantId) {
        throw new CompetitionError('SCHEDULE_PARTICIPANTS_INVALID', '只能选择当前组别内的两支不同球队', 400);
      }
      const pairingKey = [input.homeParticipantId, input.awayParticipantId].sort().join(':');
      const existing = await transaction.competitionMatch.findUnique({
        where: { stageId_pairingKey: { stageId, pairingKey } }, select: { id: true }
      });
      if (existing) throw new CompetitionError('SCHEDULE_PAIR_ALREADY_EXISTS', '这两支球队已有一场比赛', 409);
      const roundConflict = await transaction.competitionMatch.findFirst({
        where: {
          stageId, roundNumber: input.roundNumber,
          OR: [
            { homeParticipantId: { in: [input.homeParticipantId, input.awayParticipantId] } },
            { awayParticipantId: { in: [input.homeParticipantId, input.awayParticipantId] } }
          ]
        }, select: { id: true }
      });
      if (roundConflict) throw new CompetitionError('SCHEDULE_ROUND_CONFLICT', '同一轮中每支球队只能参加一场比赛', 409);
      const lastMatch = await transaction.competitionMatch.findFirst({
        where: { stageId }, orderBy: { matchNumber: 'desc' }, select: { matchNumber: true }
      });
      await transaction.competitionMatch.create({
        data: {
          stageId,
          roundNumber: input.roundNumber,
          matchNumber: (lastMatch?.matchNumber ?? 0) + 1,
          pairingKey,
          homeParticipantId: input.homeParticipantId,
          awayParticipantId: input.awayParticipantId,
          plannedAt: new Date(input.plannedAt)
        }
      });
      const updated = await transaction.competitionStage.updateMany({
        where: { id: stageId, version: input.expectedStageVersion },
        data: { version: { increment: 1 } }
      });
      if (updated.count !== 1) throw new CompetitionError('VERSION_CONFLICT', '组别已被其他管理员修改，请刷新后重试', 409);
      if (this.audit) await this.audit.record(transaction, {
        actorAdminId, leagueId, action: 'admin.competition-stage.schedule.match.create',
        resourceType: 'CompetitionStage', resourceId: stageId,
        metadata: { pairingKey, roundNumber: input.roundNumber, plannedAt: input.plannedAt }
      });
      return this.readStagePreview(transaction, stageId);
    }, input);
  }

  async generate(actorId: string, competitionId: string, key: string): Promise<SchedulePreview> {
    await this.visibility.requireVisible({ type: 'COMPETITION', id: competitionId });
    return this.receipts.execute(actorId, `competition.schedule.generate:${competitionId}`, key, async (transaction) => {
      await this.lockCompetition(transaction, competitionId);
      const competition = await transaction.competition.findUnique({ where: { id: competitionId } });
      if (!competition) throw this.notFound();
      const published = await transaction.competitionStage.findFirst({
        where: { competitionId, status: 'PUBLISHED' }
      });
      if (published) {
        throw new CompetitionError('SCHEDULE_ALREADY_PUBLISHED', 'Published schedule cannot be replaced', 409);
      }
      if (competition.status !== 'REGISTRATION_CLOSED') {
        throw new CompetitionError(
          'SCHEDULE_GENERATION_NOT_ALLOWED',
          'Schedule generation requires closed registration',
          409
        );
      }
      const participants = await transaction.competitionParticipant.findMany({
        where: { competitionId },
        orderBy: [{ admissionSequence: 'asc' }, { id: 'asc' }]
      });
      if (participants.length < 2) {
        throw new CompetitionError(
          'SCHEDULE_PARTICIPANTS_INSUFFICIENT',
          'At least two approved participants are required',
          409
        );
      }
      const pairings = this.generator(participants.map(({ id }) => id));
      const drafts = await transaction.competitionStage.findMany({
        where: { competitionId, status: 'DRAFT' }, select: { id: true }
      });
      const draftIds = drafts.map(({ id }) => id);
      if (draftIds.length > 0) {
        await transaction.competitionMatch.deleteMany({ where: { stageId: { in: draftIds } } });
        await transaction.competitionStage.deleteMany({ where: { id: { in: draftIds } } });
      }
      const stage = await transaction.competitionStage.create({
        data: { competitionId, sequence: 1, format: competition.format }
      });
      await transaction.competitionMatch.createMany({
        data: pairings.map((pairing) => ({ stageId: stage.id, ...pairing }))
      });
      return this.readPreview(transaction, competitionId, 'DRAFT');
    });
  }

  async preview(competitionId: string): Promise<SchedulePreview> {
    await this.visibility.requireVisible({ type: 'COMPETITION', id: competitionId });
    return this.readPreview(this.prisma, competitionId);
  }

  async publish(
    actorId: string,
    competitionId: string,
    input: PublishScheduleInput,
    key: string
  ): Promise<SchedulePreview> {
    await this.visibility.requireVisible({ type: 'COMPETITION', id: competitionId });
    return this.receipts.execute(actorId, `competition.schedule.publish:${competitionId}`, key, async (transaction) => {
      await this.lockCompetition(transaction, competitionId);
      const competition = await transaction.competition.findUnique({ where: { id: competitionId } });
      if (!competition) throw this.notFound();
      assertExpectedVersion(competition.version, input.expectedCompetitionVersion, 'Competition');
      if (competition.status !== 'REGISTRATION_CLOSED') {
        throw new CompetitionError('SCHEDULE_PUBLISH_NOT_ALLOWED', 'Schedule cannot be published now', 409);
      }
      const stage = await transaction.competitionStage.findFirst({ where: { competitionId, status: 'DRAFT' } });
      if (!stage) throw new CompetitionError('SCHEDULE_DRAFT_NOT_FOUND', 'Draft schedule was not found', 404);
      assertExpectedVersion(stage.version, input.expectedStageVersion, 'Schedule');

      const stageUpdate = await transaction.competitionStage.updateMany({
        where: { id: stage.id, status: 'DRAFT', version: input.expectedStageVersion },
        data: { status: 'PUBLISHED', publishedAt: new Date(), version: { increment: 1 } }
      });
      const competitionUpdate = await transaction.competition.updateMany({
        where: { id: competitionId, status: 'REGISTRATION_CLOSED', version: input.expectedCompetitionVersion },
        data: { status: 'SCHEDULED', version: { increment: 1 } }
      });
      if (stageUpdate.count !== 1 || competitionUpdate.count !== 1) {
        throw new CompetitionError('VERSION_CONFLICT', 'Schedule or competition has changed', 409);
      }
      return this.readPreview(transaction, competitionId, 'PUBLISHED');
    });
  }

  async listPublic(competitionId: string): Promise<ScheduleMatch[]> {
    await this.visibility.requireVisible({ type: 'COMPETITION', id: competitionId });
    const stages = await this.prisma.competitionStage.findMany({
      where: { competitionId, status: 'PUBLISHED' },
      select: { id: true },
      orderBy: { sequence: 'asc' }
    });
    const matches = await Promise.all(stages.map((stage) => this.matches(this.prisma, stage.id)));
    return matches.flat().map((match) => this.matchResponse(match));
  }

  async listStagePublic(stageId: string): Promise<ScheduleMatch[]> {
    await this.visibility.requireVisible({ type: 'STAGE', id: stageId });
    const stage = await this.prisma.competitionStage.findUnique({
      where: { id: stageId },
      select: { id: true, status: true }
    });
    if (!stage || stage.status !== 'PUBLISHED') return [];
    const matches = await this.matches(this.prisma, stageId);
    return matches.map((match) => this.matchResponse(match));
  }

  private async readStagePreview(
    client: CompetitionTransaction | PrismaService,
    stageId: string
  ): Promise<SchedulePreview> {
    const stage = await client.competitionStage.findUnique({ where: { id: stageId } });
    if (!stage) throw new CompetitionError('SCHEDULE_NOT_FOUND', '未找到组别赛程', 404);
    const matches = await this.matches(client, stageId);
    return {
      id: stage.id,
      competitionId: stage.competitionId,
      status: stage.status,
      version: stage.version,
      roundCount: Math.max(0, ...matches.map((match) => match.roundNumber)),
      matchCount: matches.length,
      matches: matches.map((match) => this.matchResponse(match))
    };
  }

  private async readPreview(
    client: CompetitionTransaction | PrismaService,
    competitionId: string,
    status?: CompetitionStage['status']
  ): Promise<SchedulePreview> {
    const stage = await client.competitionStage.findFirst({
      where: { competitionId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' }
    });
    if (!stage) throw new CompetitionError('SCHEDULE_NOT_FOUND', 'Schedule was not found', 404);
    const matches = await this.matches(client, stage.id);
    const responses = matches.map((match) => this.matchResponse(match));
    return {
      id: stage.id,
      competitionId,
      status: stage.status,
      version: stage.version,
      roundCount: Math.max(0, ...matches.map(({ roundNumber }) => roundNumber)),
      matchCount: matches.length,
      matches: responses
    };
  }

  private matches(client: CompetitionTransaction | PrismaService, stageId: string): Promise<MatchRecord[]> {
    return client.competitionMatch.findMany({
      where: { stageId },
      include: {
        stage: true,
        homeParticipant: { include: { seasonEntry: { include: { leagueTeam: true, owner: true } } } },
        awayParticipant: { include: { seasonEntry: { include: { leagueTeam: true, owner: true } } } },
        officialResultVersion: true
      },
      orderBy: [{ roundNumber: 'asc' }, { matchNumber: 'asc' }]
    });
  }

  private matchResponse(match: MatchRecord): ScheduleMatch {
    return {
      id: match.id,
      competitionId: match.homeParticipant.competitionId,
      stageId: match.stageId,
      stageCode: match.stage.stageCode,
      stageDisplayName: match.stage.displayName,
      roundNumber: match.roundNumber,
      pairingKey: match.pairingKey,
      matchNumber: match.matchNumber,
      homeParticipant: this.participant(match.homeParticipant),
      awayParticipant: this.participant(match.awayParticipant),
      plannedAt: match.plannedAt?.toISOString() ?? null,
      status: match.status,
      resultConfirmationDeadlineAt: match.resultConfirmationDeadlineAt?.toISOString() ?? null,
      version: match.version,
      advancement: match.advancementWinnerParticipantId ? { winnerParticipantId: match.advancementWinnerParticipantId, reason: match.advancementReason ?? "" } : null,
      officialResult: match.officialResultVersion ? {
        resultVersionId: match.officialResultVersion.id,
        version: match.officialResultVersion.version,
        homeScore: match.officialResultVersion.homeScore,
        awayScore: match.officialResultVersion.awayScore,
        status: match.officialResultVersion.status === 'SUPERSEDED' ? 'SUPERSEDED' : 'OFFICIAL'
      } : null,
      resultVersions: [],
      createdAt: match.createdAt.toISOString(),
      updatedAt: match.updatedAt.toISOString()
    };
  }

  private participant(participant: MatchRecord['homeParticipant']) {
    const status = participant.seasonEntry?.leagueTeam.status;
    return {
      id: participant.id,
      displayName: participant.displayNameSnapshot,
      participantType: participant.participantType,
      teamLifecycleStatus: status === 'ACTIVE' || status === 'ARCHIVED' ? status : null,
      teamNumber: participant.seasonEntry?.teamNumberSnapshot
        ?? participant.seasonEntry?.leagueTeam.teamNumber ?? null,
      teamName: participant.seasonEntry?.teamNameSnapshot
        ?? participant.seasonEntry?.leagueTeam.name ?? null,
      teamShortName: participant.seasonEntry?.leagueTeam.shortName ?? null,
      teamLogoUrl: participant.seasonEntry?.teamLogoUrlSnapshot
        ?? participant.seasonEntry?.leagueTeam.logoUrl ?? null,
      ownerDisplayName: participant.seasonEntry?.leagueTeam.ownerAlias ?? null
    };
  }

  private lockCompetition(transaction: CompetitionTransaction, competitionId: string): Promise<unknown> {
    return transaction.$queryRaw`SELECT id FROM competitions WHERE id = ${competitionId} FOR UPDATE`;
  }

  private notFound(): CompetitionError {
    return new CompetitionError('COMPETITION_NOT_FOUND', 'Competition was not found', 404);
  }

  private requireAdminReceipts(): AdminMutationReceiptService {
    if (!this.adminReceipts) throw new Error('Admin schedule receipts are not configured');
    return this.adminReceipts;
  }

  private assertManagedStage(
    stage: null | {
      status: CompetitionStage['status'];
      version: number;
      competitionId: string;
      competition: {
        competitionType: string;
        season: null | { id: string; leagueId: string; status: string; version: number };
      };
    },
    leagueId: string
  ): asserts stage is NonNullable<typeof stage> {
    if (!stage) throw new CompetitionError('COMPETITION_STAGE_NOT_FOUND', '未找到联赛组别', 404);
    if (!['DIVISION_LEAGUE', 'GROUP_KNOCKOUT_CUP'].includes(stage.competition.competitionType)
      || !stage.competition.season
      || stage.competition.season.leagueId !== leagueId) {
      throw new CompetitionError('COMPETITION_STAGE_NOT_IN_LEAGUE', '组别不属于当前联赛', 404);
    }
  }
}
