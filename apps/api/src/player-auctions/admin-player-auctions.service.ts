import { Inject, Injectable } from '@nestjs/common';
import type {
  CancelPlayerAuctionBatchRequest,
  RecoverPlayerAuctionBatchRequest,
  CreatePlayerAuctionBatchRequest,
  PreparePlayerAuctionBatchRequest,
  ReplacePlayerAuctionLotsRequest,
  ReviewPlayerAuctionLotRequest,
  PlayerAuctionTransitionRequest,
  UpdatePlayerAuctionBatchRequest
} from '@efm/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AdminAuthorizationService } from '../admin/admin-authorization.service.js';
import { AdminMutationReceiptService } from '../admin/admin-mutation-receipt.service.js';
import { AuditLogService } from '../admin/audit-log.service.js';
import { RosterTransactionsService } from '../league-rosters/roster-transactions.service.js';
import { PlayerAuctionError, auctionVersionConflict } from './player-auction.errors.js';
import { PlayerAuctionStateService } from './player-auction-state.service.js';
import { PlayerAuctionWorker } from './player-auction-worker.js';
import { PlayerAuctionMessageFormatter } from './player-auction-message.formatter.js';
import { WECHAT_BOT_CONFIG, type WechatBotRuntimeConfig } from '../wechat-bot/wechat-bot.config.js';
import { paginateWechatMessage } from '../wechat-bot/wechat-message-formatter.js';

const DETAIL_INCLUDE = {
  groupBinding: { select: { displayName: true } },
  lots: {
    include: {
      bids: { include: { leagueTeam: { select: { teamNumber: true, name: true } }, user: { select: { displayName: true } } }, orderBy: [{ wechatSentAt: 'asc' }, { wechatSortKey: 'asc' }, { wechatMessageId: 'asc' }] },
      review: {
        include: {
          computedWinnerTeam: { select: { name: true } },
          reviewedWinnerTeam: { select: { name: true } }
        }
      },
      currentHighestBid: { include: { leagueTeam: { select: { name: true } } } }
    },
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }]
  }
} satisfies Prisma.PlayerAuctionBatchInclude;

type AuctionClient = Prisma.TransactionClient | PrismaService;
type BatchRecord = Prisma.PlayerAuctionBatchGetPayload<{ include: typeof DETAIL_INCLUDE }>;
type BatchSummaryInput = Pick<BatchRecord, 'id' | 'leagueId' | 'groupBindingId' | 'bidChannel' | 'name' | 'status' | 'currentLotId' | 'version' | 'createdAt' | 'updatedAt' | 'groupBinding'> & {
  _count?: { lots: number };
  lots?: BatchRecord['lots'];
};
type LotRecord = BatchRecord['lots'][number];
type ReviewRecord = NonNullable<LotRecord['review']>;
const NOMINATION_NO_BID_PRICE = 10;
type NoBidAwardPreview = { leagueTeamId: string; teamNumber: number | null; teamName: string; ownerAlias: string; price: number };

@Injectable()
export class AdminPlayerAuctionsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AdminAuthorizationService) private readonly authorization: AdminAuthorizationService,
    @Inject(AdminMutationReceiptService) private readonly receipts: AdminMutationReceiptService,
    @Inject(AuditLogService) private readonly audit: AuditLogService,
    @Inject(PlayerAuctionStateService) private readonly state: PlayerAuctionStateService,
    @Inject(PlayerAuctionWorker) private readonly worker: PlayerAuctionWorker,
    @Inject(RosterTransactionsService) private readonly rosterTransactions: RosterTransactionsService,
    @Inject(WECHAT_BOT_CONFIG) private readonly config: Pick<WechatBotRuntimeConfig, 'heartbeatTimeoutMs'> = { heartbeatTimeoutMs: 60_000 }
  ) {}

  async list(actorAdminId: string, leagueId: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    const batches = await this.prisma.playerAuctionBatch.findMany({
      where: { leagueId },
      include: { groupBinding: { select: { displayName: true } }, _count: { select: { lots: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    });
    return { items: batches.map((batch) => this.summary(batch)) };
  }

  async detail(actorAdminId: string, leagueId: string, batchId: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    let batch = await this.batch(this.prisma, leagueId, batchId);
    const currentLotId = batch.currentLotId;
    const current = batch.bidChannel === 'MINIPROGRAM' && batch.status === 'ACTIVE'
      ? batch.lots.find((lot) => lot.id === currentLotId)
      : null;
    if (current?.status === 'ACTIVE' && current.deadlineAt) {
      const rows = await this.prisma.$queryRaw<Array<{ databaseNow: Date }>>`SELECT UTC_TIMESTAMP(3) AS databaseNow`;
      if (rows[0]?.databaseNow && current.deadlineAt <= rows[0].databaseNow) {
        await this.worker.closeDueLot(current.id, current.deadlineEpoch);
        batch = await this.batch(this.prisma, leagueId, batchId);
      }
    }
    return this.view(batch, await this.noBidAwardPreviews(batch));
  }

  async create(actorAdminId: string, leagueId: string, input: CreatePlayerAuctionBatchRequest, key: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.create:${leagueId}`, key, async (tx) => {
      const group = input.bidChannel === 'WECHAT_GROUP'
        ? await tx.wechatGroupBinding.findFirst({
          where: {
            id: input.groupBindingId!,
            leagueId,
            enabled: true,
            capabilities: { some: { capability: 'PLAYER_AUCTION' } }
          }
        })
        : null;
      if (input.bidChannel === 'WECHAT_GROUP' && !group) {
        throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群未启用、未开启球员拍卖或不属于当前联赛', 409);
      }
      if (group && group.version !== input.expectedVersion) throw auctionVersionConflict();
      const created = await tx.playerAuctionBatch.create({
        data: {
          leagueId,
          groupBindingId: group?.id ?? null,
          bidChannel: input.bidChannel,
          name: input.name,
          createdByAdminId: actorAdminId
        }
      });
      await this.audit.record(tx, {
        actorAdminId, leagueId, action: 'admin.player-auction.create',
        resourceType: 'PlayerAuctionBatch', resourceId: created.id,
        metadata: { groupBindingId: group?.id ?? null, bidChannel: input.bidChannel, name: input.name }
      });
      return this.view(await this.batch(tx, leagueId, created.id));
    }, input);
  }

  async update(actorAdminId: string, leagueId: string, batchId: string, input: UpdatePlayerAuctionBatchRequest, key: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.update:${batchId}`, key, async (tx) => {
      const batch = await this.batch(tx, leagueId, batchId);
      this.requireDraft(batch);
      const bidChannel = input.bidChannel ?? batch.bidChannel;
      let groupBindingId: string | null = null;
      if (bidChannel === 'WECHAT_GROUP') {
        groupBindingId = input.groupBindingId ?? batch.groupBindingId;
        if (!groupBindingId) throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群拍卖缺少通知群', 409);
        const group = await tx.wechatGroupBinding.findFirst({
          where: {
            id: groupBindingId,
            leagueId,
            enabled: true,
            capabilities: { some: { capability: 'PLAYER_AUCTION' } }
          }
        });
        if (!group) throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群未启用、未开启球员拍卖或不属于当前联赛', 409);
        if (input.groupBindingVersion !== undefined && group.version !== input.groupBindingVersion) {
          throw auctionVersionConflict();
        }
      }
      const updated = await tx.playerAuctionBatch.updateMany({
        where: { id: batchId, leagueId, version: input.expectedVersion, status: 'DRAFT' },
        data: {
          name: input.name,
          bidChannel,
          groupBindingId,
          version: { increment: 1 }
        }
      });
      if (updated.count !== 1) throw auctionVersionConflict();
      return this.view(await this.batch(tx, leagueId, batchId));
    }, input);
  }

  async replaceLots(actorAdminId: string, leagueId: string, batchId: string, input: ReplacePlayerAuctionLotsRequest, key: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.replace-lots:${batchId}`, key, async (tx) => {
      const batch = await this.batch(tx, leagueId, batchId);
      this.requireDraft(batch);
      if (batch.version !== input.expectedVersion) throw auctionVersionConflict();
      const playerIds = [...new Set(input.lots.map((lot) => lot.playerId))];
      const cardIds = [...new Set(input.lots.map((lot) => lot.playerCardId).filter(Boolean))];
      const [players, cards] = await Promise.all([
        tx.footballPlayer.findMany({ where: { id: { in: playerIds }, publishedAt: { not: null } } }),
        cardIds.length ? tx.playerCard.findMany({ where: { id: { in: cardIds }, status: 'ACTIVE', publishedAt: { not: null } } }) : []
      ]);
      const playerById = new Map(players.map((player) => [player.id, player]));
      const cardById = new Map(cards.map((card) => [card.id, card]));
      if (players.length !== playerIds.length) {
        throw new PlayerAuctionError('AUCTION_PLAYER_INVALID', '球员不存在或尚未发布', 409);
      }
      for (const lot of input.lots) {
        const card = lot.playerCardId ? cardById.get(lot.playerCardId) : undefined;
        if (!card || card.playerId !== lot.playerId || card.status !== 'ACTIVE' || !card.publishedAt) {
          throw new PlayerAuctionError('AUCTION_CARD_INVALID', '球员卡不存在、不可用或不属于该球员', 409);
        }
      }
      await this.requireEligibleNominations(tx, leagueId, input.lots);
      await this.requireUnownedPlayers(tx, leagueId, playerIds);
      await tx.playerAuctionLot.deleteMany({ where: { batchId } });
      await tx.playerAuctionLot.createMany({
        data: input.lots.map((lot) => {
          const player = playerById.get(lot.playerId)!;
          const card = cardById.get(lot.playerCardId)!;
          const playerNameSnapshot = player.nameZh ?? player.nameEn ?? player.shortName ?? player.id;
          return {
            batchId,
            footballPlayerId: player.id,
            playerCardId: card.id,
            nominationId: lot.nominationId ?? null,
            displayOrder: lot.displayOrder,
            playerNameSnapshot,
            playerSnapshot: {
              nameZh: player.nameZh, nameEn: player.nameEn, nationality: player.nationality,
              club: player.club, card: {
                id: card.id, imageUrl: card.imageUrl,
                cardName: card.cardName, position: card.position,
                overallRating: card.overallRating, cardType: card.cardType
              }
            },
            startingPrice: lot.startingPrice,
            minimumIncrement: lot.minimumIncrement
          };
        })
      });
      const updated = await tx.playerAuctionBatch.updateMany({
        where: { id: batchId, version: input.expectedVersion, status: 'DRAFT' },
        data: { version: { increment: 1 } }
      });
      if (updated.count !== 1) throw auctionVersionConflict();
      return this.view(await this.batch(tx, leagueId, batchId));
    }, input);
  }

  async prepare(actorAdminId: string, leagueId: string, batchId: string, input: PreparePlayerAuctionBatchRequest, key: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.prepare:${batchId}`, key, async (tx) => {
      const batch = await this.batch(tx, leagueId, batchId);
      this.requireDraft(batch);
      if (batch.lots.length === 0) throw new PlayerAuctionError('AUCTION_LOTS_REQUIRED', '至少配置一名拍卖球员', 409);
      await tx.$queryRaw`SELECT id FROM leagues WHERE id = ${leagueId} FOR UPDATE`;
      await this.requireEligibleNominations(tx, leagueId, batch.lots.map((lot) => ({ nominationId: lot.nominationId, playerId: lot.footballPlayerId })));
      await this.requireUnownedPlayers(tx, leagueId, batch.lots.map((lot) => lot.footballPlayerId));
      if (batch.bidChannel === 'WECHAT_GROUP') {
        if (!batch.groupBindingId) {
          throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群拍卖缺少通知群', 409);
        }
        await tx.$queryRaw`SELECT id FROM wechat_group_bindings WHERE id = ${batch.groupBindingId} FOR UPDATE`;
        const group = await tx.wechatGroupBinding.findFirst({
          where: {
            id: batch.groupBindingId,
            leagueId,
            enabled: true,
            capabilities: { some: { capability: 'PLAYER_AUCTION' } }
          },
          select: { id: true }
        });
        if (!group) {
          throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群未启用、未开启球员拍卖或不属于当前联赛', 409);
        }
      }
      const conflict = await tx.playerAuctionBatch.findFirst({
        where: {
          leagueId,
          id: { not: batchId },
          status: { in: ['READY', 'ACTIVE', 'PAUSED', 'RECOVERY_REQUIRED'] }
        },
        select: { id: true }
      });
      if (conflict) throw new PlayerAuctionError('AUCTION_LEAGUE_BUSY', '该联赛已有未结束的拍卖', 409);
      const updated = await tx.playerAuctionBatch.updateMany({
        where: { id: batchId, leagueId, version: input.expectedVersion, status: 'DRAFT' },
        data: { status: 'READY', version: { increment: 1 } }
      });
      if (updated.count !== 1) throw auctionVersionConflict();
      await this.audit.record(tx, {
        actorAdminId, leagueId, action: 'admin.player-auction.prepare',
        resourceType: 'PlayerAuctionBatch', resourceId: batchId,
        metadata: { lotCount: batch.lots.length, groupBindingId: batch.groupBindingId }
      });
      return this.view(await this.batch(tx, leagueId, batchId));
    }, input);
  }

  start(actorAdminId: string, leagueId: string, batchId: string, input: PlayerAuctionTransitionRequest, key: string) {
    return this.transition(actorAdminId, leagueId, batchId, input, key, 'start');
  }

  pause(actorAdminId: string, leagueId: string, batchId: string, input: PlayerAuctionTransitionRequest, key: string) {
    return this.transition(actorAdminId, leagueId, batchId, input, key, 'pause');
  }

  resume(actorAdminId: string, leagueId: string, batchId: string, input: PlayerAuctionTransitionRequest, key: string) {
    return this.transition(actorAdminId, leagueId, batchId, input, key, 'resume');
  }

  recover(actorAdminId: string, leagueId: string, batchId: string, input: RecoverPlayerAuctionBatchRequest, key: string) {
    return this.transition(actorAdminId, leagueId, batchId, input, key, 'recover');
  }

  private async transition(
    actorAdminId: string,
    leagueId: string,
    batchId: string,
    input: PlayerAuctionTransitionRequest | RecoverPlayerAuctionBatchRequest,
    key: string,
    action: 'start' | 'pause' | 'resume' | 'recover'
  ) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.${action}:${batchId}`, key, async (tx) => {
      const batch = await this.batch(tx, leagueId, batchId);
      await tx.$queryRaw`SELECT id FROM leagues WHERE id = ${leagueId} FOR UPDATE`;
      const group = batch.bidChannel === 'WECHAT_GROUP' && action !== 'pause'
        ? await this.requireReadyGroup(tx, batch) : null;
      if (action === 'recover') {
        if (!group || !('reason' in input) || !input.reason.trim()) {
          throw new PlayerAuctionError('AUCTION_RECOVERY_NOT_REQUIRED', '仅支持人工核对后恢复微信群拍卖', 409);
        }
        const pending = await tx.wechatOutboxMessage.count({ where: {
          deviceId: group.deviceId, targetId: group.wechatGroupId, OR: [
            { status: 'LEASED' },
            { status: 'FAILED', createdAt: { gte: batch.createdAt },
              failureCode: { in: ['WECHAT_SEND_UNCONFIRMED', 'PROCESS_RESTART_DURING_SEND', 'WECHAT_SEND_EXCEPTION'] } }
          ]
        } });
        if (pending) throw new PlayerAuctionError('AUCTION_SEND_UNCERTAIN', '群消息仍在发送或结果不确定，请先核对', 409);
        const recovered = await this.state.recoverBatch(tx, batch.id, input.expectedVersion);
        const player = batch.lots.find((lot) => lot.id === recovered.lotId);
        await tx.wechatOutboxMessage.create({ data: {
          deviceId: group.deviceId, targetType: 'GROUP', targetId: group.wechatGroupId,
          businessKey: `auction:${batch.id}:admin-recover:${input.expectedVersion}`,
          text: `${batch.name} · ${player?.playerNameSnapshot ?? '当前拍品'}已人工恢复，重新开始 30 秒倒计时。`, priority: 500, scheduledAt: new Date()
        } });
      } else if (action === 'start') {
        const started = await this.state.startBatch(tx, batch.id, input.expectedVersion);
        if (group) {
          await this.enqueueOpening(tx, batch, started.lotId, group);
        }
      } else if (action === 'pause') await this.state.pauseBatch(tx, batch.id, input.expectedVersion);
      else await this.state.resumeBatch(tx, batch.id, input.expectedVersion);
      await this.audit.record(tx, {
        actorAdminId,
        leagueId,
        action: `admin.player-auction.${action}`,
        resourceType: 'PlayerAuctionBatch',
        resourceId: batchId,
        ...('reason' in input ? { reason: input.reason } : {}),
        metadata: { previousStatus: batch.status }
      });
      return this.view(await this.batch(tx, leagueId, batchId));
    }, input);
  }

  private async requireReadyGroup(tx: Prisma.TransactionClient, batch: BatchRecord) {
    const group = batch.groupBindingId && await tx.wechatGroupBinding.findFirst({
      where: {
        id: batch.groupBindingId, leagueId: batch.leagueId, enabled: true,
        device: { status: 'ACTIVE', screenLocked: false, loginStatus: 'LOGGED_IN', circuitStatus: 'CLOSED',
          lastHeartbeatAt: { gte: new Date(Date.now() - this.config.heartbeatTimeoutMs) } }, capabilities: { some: { capability: 'PLAYER_AUCTION' } }
      },
      select: { deviceId: true, wechatGroupId: true }
    });
    if (!group) throw new PlayerAuctionError('AUCTION_GROUP_INVALID', '微信群拍卖需要已启用的群和在线、可发信的机器人', 409);
    return group;
  }

  private async enqueueOpening(tx: Prisma.TransactionClient, batch: BatchRecord, lotId: string, group: { deviceId: string; wechatGroupId: string }) {
    const first = batch.lots.find(lot => lot.id === lotId);
    if (!first) throw new PlayerAuctionError('AUCTION_LOTS_REQUIRED', '没有可开始的拍卖球员', 409);
    const formatter = new PlayerAuctionMessageFormatter();
    const opening = formatter.opening({
      displayOrder: first.displayOrder, playerName: first.playerNameSnapshot,
      playerSnapshot: first.playerSnapshot as Record<string, unknown>,
      startingPrice: first.startingPrice, minimumIncrement: first.minimumIncrement
    });
    const queue = formatter.queue(batch.lots.map(lot => ({
      displayOrder: lot.displayOrder, playerName: lot.playerNameSnapshot, startingPrice: lot.startingPrice
    })));
    // Put the live lot on the first page even for long queues. The admin receipt,
    // state change and notifications commit together, so a retry cannot resend.
    const pages = paginateWechatMessage(batch.name, [opening, queue]);
    const now = Date.now();
    await tx.wechatOutboxMessage.createMany({
      data: pages.map((text, index) => ({
        deviceId: group.deviceId, targetType: 'GROUP' as const, targetId: group.wechatGroupId,
        businessKey: `auction:${batch.id}:admin-start:${index}`, text, priority: 500,
        scheduledAt: new Date(now + index)
      }))
    });
  }

  async cancel(actorAdminId: string, leagueId: string, batchId: string, input: CancelPlayerAuctionBatchRequest, key: string) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.cancel:${batchId}`, key, (tx) => this.cancelWithClient(tx, actorAdminId, leagueId, batchId, input), input);
  }

  async cancelWithClient(tx: Prisma.TransactionClient, actorAdminId: string, leagueId: string, batchId: string, input: CancelPlayerAuctionBatchRequest) {
      const batch = await this.batch(tx, leagueId, batchId);
      if (['COMPLETED', 'CANCELLED'].includes(batch.status)) {
        throw new PlayerAuctionError('AUCTION_CANNOT_CANCEL', '已结束的拍卖不能取消', 409);
      }
      const now = new Date();
      const updated = await tx.playerAuctionBatch.updateMany({
        where: { id: batchId, leagueId, version: input.expectedVersion, status: batch.status },
        data: { status: 'CANCELLED', currentLotId: null, cancelledAt: now, version: { increment: 1 } }
      });
      if (updated.count !== 1) throw auctionVersionConflict();
      await tx.playerAuctionLot.updateMany({
        where: { batchId, status: { in: ['QUEUED', 'ACTIVE', 'PAUSED'] } },
        data: { status: 'VOID', deadlineAt: null, pausedRemainingMs: null, closedAt: now, deadlineEpoch: { increment: 1 }, version: { increment: 1 } }
      });
      await this.audit.record(tx, {
        actorAdminId, leagueId, action: 'admin.player-auction.cancel', resourceType: 'PlayerAuctionBatch',
        resourceId: batchId, reason: input.reason, metadata: { previousStatus: batch.status }
      });
      return this.view(await this.batch(tx, leagueId, batchId));


  }

  async reviewLot(
    actorAdminId: string,
    leagueId: string,
    batchId: string,
    lotId: string,
    input: ReviewPlayerAuctionLotRequest,
    key: string
  ) {
    await this.authorization.requireLeagueAccess(actorAdminId, leagueId);
    return this.receipts.execute(actorAdminId, `admin.player-auction.review:${lotId}`, key, (tx) => this.reviewLotWithClient(tx, actorAdminId, leagueId, batchId, lotId, input), input);
  }

  async reviewLotWithClient(tx: Prisma.TransactionClient, actorAdminId: string, leagueId: string, batchId: string, lotId: string, input: ReviewPlayerAuctionLotRequest) {
      await this.batch(tx, leagueId, batchId);
      const lot = await tx.playerAuctionLot.findFirst({
        where: { id: lotId, batchId, batch: { leagueId } },
        include: { currentHighestBid: { include: { leagueTeam: { select: { name: true } } } }, review: true }
      });
      if (!lot) throw new PlayerAuctionError('AUCTION_LOT_NOT_FOUND', '拍卖球员不存在', 404);
      if (!['PENDING_REVIEW', 'NO_BID'].includes(lot.status) || lot.review) {
        throw new PlayerAuctionError('AUCTION_REVIEW_NOT_ALLOWED', '当前拍卖结果不能审核', 409);
      }
      if (lot.version !== input.expectedVersion) throw auctionVersionConflict();
      if (lot.status === 'NO_BID' && input.decision === 'ADJUST') {
        throw new PlayerAuctionError('AUCTION_REVIEW_NOT_ALLOWED', '无人出价结果不能调整为成交结果', 409);
      }
      let reviewedTeamId = lot.currentHighestBid?.leagueTeamId ?? null;
      let reviewedPrice = lot.currentPrice;
      if (lot.status === 'NO_BID' && input.decision === 'CONFIRM' && lot.nominationId) {
        const source = await tx.playerNomination.findUnique({
          where: { id: lot.nominationId },
          include: { window: { include: { season: { select: { leagueId: true } } } } }
        });
        if (!source || source.footballPlayerId !== lot.footballPlayerId || source.window.season.leagueId !== leagueId) {
          throw new PlayerAuctionError('AUCTION_NOMINATION_INELIGIBLE', '提名来源已失效，不能确认底价入队', 409);
        }
        const earliest = await tx.playerNomination.findFirst({
          where: { windowId: source.windowId, footballPlayerId: lot.footballPlayerId, withdrawnAt: null, leagueTeam: { leagueId, status: 'ACTIVE' } },
          orderBy: [{ effectiveSubmittedAt: 'asc' }, { id: 'asc' }]
        });
        if (!earliest) throw new PlayerAuctionError('AUCTION_NOMINATION_INELIGIBLE', '没有有效提名者，不能确认底价入队', 409);
        reviewedTeamId = earliest.leagueTeamId;
        reviewedPrice = NOMINATION_NO_BID_PRICE;
      } else if (input.decision === 'ADJUST') {
        reviewedTeamId = input.reviewedTeamId;
        reviewedPrice = input.reviewedPrice;
      } else if (input.decision === 'VOID') {
        reviewedTeamId = null;
        reviewedPrice = null;
      }
      const reviewedTeam = reviewedTeamId
        ? await tx.leagueTeam.findFirst({
            where: { id: reviewedTeamId, leagueId, status: 'ACTIVE' },
            include: { owner: { select: { displayName: true } } }
          })
        : null;
      if (reviewedTeamId && !reviewedTeam) {
        throw new PlayerAuctionError('AUCTION_REVIEW_TEAM_INVALID', '成交球队不属于当前联赛', 409);
      }
      if (reviewedTeamId && reviewedPrice !== null) {
        if (!lot.playerCardId) throw new PlayerAuctionError('AUCTION_CARD_INVALID', '拍卖球员缺少可入队的球员卡', 409);
        const league = await tx.league.findUnique({ where: { id: leagueId }, select: { currentSeasonId: true } });
        if (!league?.currentSeasonId) throw new PlayerAuctionError('AUCTION_SEASON_REQUIRED', '联赛尚无当前赛季，无法完成拍卖入队', 409);
        await this.rosterTransactions.acquireAuctionWithClient(tx, {
          seasonId: league.currentSeasonId,
          targetLeagueTeamId: reviewedTeamId,
          playerCardId: lot.playerCardId,
          amountMinor: reviewedPrice,
          idempotencyKey: `auction:${lot.id}`,
          reason: `拍卖成交：${batchId} / ${lot.id}`
        }, actorAdminId);
      }
      const review = await tx.playerAuctionReview.create({
        data: {
          lotId,
          decision: input.decision,
          computedWinnerTeamId: lot.currentHighestBid?.leagueTeamId ?? null,
          computedPrice: lot.currentPrice,
          reviewedWinnerTeamId: reviewedTeamId,
          reviewedPrice,
          winnerTeamNumberSnapshot: reviewedTeam?.teamNumber ?? null,
          winnerTeamNameSnapshot: reviewedTeam?.name ?? null,
          winnerDisplayNameSnapshot: reviewedTeam?.owner.displayName ?? null,
          reviewedByAdminId: actorAdminId,
          reason: input.reason ?? null
        },
        include: {
          computedWinnerTeam: { select: { name: true } },
          reviewedWinnerTeam: { select: { name: true } }
        }
      });
      const update = await tx.playerAuctionLot.updateMany({
        where: { id: lotId, batchId, version: input.expectedVersion, status: lot.status },
        data: { status: input.decision === 'VOID' ? 'VOID' : 'REVIEWED', reviewedAt: review.reviewedAt, version: { increment: 1 } }
      });
      if (update.count !== 1) throw auctionVersionConflict();
      await this.audit.record(tx, {
        actorAdminId, leagueId, action: 'admin.player-auction.review', resourceType: 'PlayerAuctionLot',
        resourceId: lotId, reason: input.reason ?? null,
        metadata: { decision: input.decision, computedWinnerTeamId: lot.currentHighestBid?.leagueTeamId ?? null, computedPrice: lot.currentPrice, reviewedWinnerTeamId: reviewedTeamId, reviewedPrice }
      });
      return { lotId, status: input.decision === 'VOID' ? 'VOID' : 'REVIEWED', review: this.reviewView(review) };


  }

  private async batch(client: AuctionClient, leagueId: string, batchId: string): Promise<BatchRecord> {
    const batch = await client.playerAuctionBatch.findFirst({ where: { id: batchId, leagueId }, include: DETAIL_INCLUDE });
    if (!batch) throw new PlayerAuctionError('AUCTION_NOT_FOUND', '拍卖批次不存在', 404);
    return batch;
  }

  private requireDraft(batch: { status: string }) {
    if (batch.status !== 'DRAFT') throw new PlayerAuctionError('AUCTION_DRAFT_REQUIRED', '只有草稿拍卖可以编辑', 409);
  }

  private async requireEligibleNominations(client: AuctionClient, leagueId: string, lots: Array<{ nominationId?: string | null | undefined; playerId: string }>) {
    const sourced = lots.filter((lot): lot is { nominationId: string; playerId: string } => Boolean(lot.nominationId));
    if (!sourced.length) return;
    const ids = [...new Set(sourced.map((lot) => lot.nominationId))];
    const nominations = await client.playerNomination.findMany({
      where: { id: { in: ids }, withdrawnAt: null, window: { season: { leagueId } } },
      select: { id: true, footballPlayerId: true }
    });
    const byId = new Map(nominations.map((nomination) => [nomination.id, nomination.footballPlayerId]));
    if (byId.size !== ids.length || sourced.some((lot) => byId.get(lot.nominationId) !== lot.playerId)) {
      throw new PlayerAuctionError('AUCTION_NOMINATION_INELIGIBLE', '提名来源失效或与球员不匹配，请刷新候选名单', 409);
    }
    const ownerships = await client.leaguePlayerOwnership.findMany({
      where: { leagueId, footballPlayerId: { in: [...new Set(sourced.map((lot) => lot.playerId))] }, status: 'ACTIVE' },
      select: { footballPlayerId: true }
    });
    if (ownerships.length) throw new PlayerAuctionError('AUCTION_NOMINATION_INELIGIBLE', '提名球员已被签约，不能导入或准备拍卖', 409);
  }

  private async requireUnownedPlayers(client: AuctionClient, leagueId: string, playerIds: string[]) {
    if (!playerIds.length) return;
    const ownership = await client.leaguePlayerOwnership.findFirst({
      where: { leagueId, footballPlayerId: { in: [...new Set(playerIds)] }, status: 'ACTIVE' },
      select: { footballPlayerId: true }
    });
    if (ownership) {
      throw new PlayerAuctionError('AUCTION_PLAYER_ALREADY_OWNED', '球员已归属本联赛球队，不能加入拍卖', 409);
    }
  }

  private summary(batch: BatchSummaryInput) {
    return {
      id: batch.id, leagueId: batch.leagueId, groupBindingId: batch.groupBindingId,
      bidChannel: batch.bidChannel, groupDisplayName: batch.groupBinding?.displayName ?? null,
      name: batch.name, status: batch.status,
      lotCount: batch._count?.lots ?? batch.lots?.length ?? 0, currentLotId: batch.currentLotId,
      version: batch.version, createdAt: batch.createdAt.toISOString(), updatedAt: batch.updatedAt.toISOString()
    };
  }

  private async noBidAwardPreviews(batch: BatchRecord): Promise<Map<string, NoBidAwardPreview>> {
    const lots = batch.lots.filter((lot) => lot.status === 'NO_BID' && lot.nominationId);
    const result = new Map<string, NoBidAwardPreview>();
    if (!lots.length) return result;
    const sources = await this.prisma.playerNomination.findMany({
      where: { id: { in: lots.map((lot) => lot.nominationId!) } },
      select: { id: true, windowId: true, footballPlayerId: true, window: { select: { season: { select: { leagueId: true } } } } }
    });
    const sourceById = new Map(sources.map((source) => [source.id, source]));
    const valid = lots.flatMap((lot) => {
      const source = sourceById.get(lot.nominationId!);
      return source && source.footballPlayerId === lot.footballPlayerId && source.window.season.leagueId === batch.leagueId
        ? [{ lot, source }] : [];
    });
    if (!valid.length) return result;
    const nominations = await this.prisma.playerNomination.findMany({
      where: { withdrawnAt: null, leagueTeam: { leagueId: batch.leagueId, status: 'ACTIVE' },
        OR: valid.map(({ lot, source }) => ({ windowId: source.windowId, footballPlayerId: lot.footballPlayerId })) },
      select: { windowId: true, footballPlayerId: true, leagueTeamId: true, leagueTeam: { select: { teamNumber: true, name: true, ownerAlias: true, status: true } } },
      orderBy: [{ effectiveSubmittedAt: 'asc' }, { id: 'asc' }]
    });
    const earliest = new Map<string, typeof nominations[number]>();
    for (const nomination of nominations) {
      const key = `${nomination.windowId}:${nomination.footballPlayerId}`;
      if (!earliest.has(key)) earliest.set(key, nomination);
    }
    for (const { lot, source } of valid) {
      const nomination = earliest.get(`${source.windowId}:${lot.footballPlayerId}`);
      if (nomination?.leagueTeam.status === 'ACTIVE') result.set(lot.id, {
        leagueTeamId: nomination.leagueTeamId,
        teamNumber: nomination.leagueTeam.teamNumber,
        teamName: nomination.leagueTeam.name,
        ownerAlias: nomination.leagueTeam.ownerAlias,
        price: NOMINATION_NO_BID_PRICE
      });
    }
    return result;
  }

  private view(batch: BatchRecord, noBidAwards = new Map<string, NoBidAwardPreview>()) {
    return {
      id: batch.id, leagueId: batch.leagueId, groupBindingId: batch.groupBindingId,
      bidChannel: batch.bidChannel, name: batch.name, status: batch.status,
      currentLotId: batch.currentLotId, version: batch.version,
      startedAt: batch.startedAt?.toISOString() ?? null, completedAt: batch.completedAt?.toISOString() ?? null,
      cancelledAt: batch.cancelledAt?.toISOString() ?? null, createdAt: batch.createdAt.toISOString(),
      updatedAt: batch.updatedAt.toISOString(), lots: batch.lots.map((lot) => this.lotView(lot, noBidAwards.get(lot.id) ?? null))
    };
  }

  private lotView(lot: LotRecord, noBidAward: NoBidAwardPreview | null) {
    return {
      id: lot.id, displayOrder: lot.displayOrder, playerId: lot.footballPlayerId,
      playerCardId: lot.playerCardId, nominationId: lot.nominationId, noBidAward, playerName: lot.playerNameSnapshot,
      playerSnapshot: lot.playerSnapshot, startingPrice: lot.startingPrice,
      minimumIncrement: lot.minimumIncrement, status: lot.status, currentPrice: lot.currentPrice,
      currentHighestBidId: lot.currentHighestBidId, deadlineAt: lot.deadlineAt?.toISOString() ?? null,
      deadlineEpoch: lot.deadlineEpoch, pausedRemainingMs: lot.pausedRemainingMs, version: lot.version,
      bids: lot.bids.map((bid) => ({
        id: bid.id, leagueTeamId: bid.leagueTeamId, teamNumber: bid.leagueTeam?.teamNumber ?? null,
        teamName: bid.leagueTeam?.name ?? null, userId: bid.userId,
        bidderDisplayName: bid.user?.displayName ?? null, source: bid.source, amount: bid.amount,
        result: bid.result, rejectionReason: bid.rejectionReason,
        wechatMessageId: bid.wechatMessageId, wechatSortKey: bid.wechatSortKey,
        wechatSentAt: bid.wechatSentAt?.toISOString() ?? null,
        submittedAt: bid.submittedAt.toISOString(), receivedAt: bid.receivedAt.toISOString()
      })),
      review: lot.review ? this.reviewView(lot.review) : null,
      startedAt: lot.startedAt?.toISOString() ?? null, closedAt: lot.closedAt?.toISOString() ?? null,
      reviewedAt: lot.reviewedAt?.toISOString() ?? null
    };
  }

  private reviewView(review: ReviewRecord) {
    return {
      id: review.id, decision: review.decision, computedWinnerTeamId: review.computedWinnerTeamId,
      computedWinnerTeamName: review.computedWinnerTeam?.name ?? null, computedPrice: review.computedPrice,
      reviewedWinnerTeamId: review.reviewedWinnerTeamId,
      reviewedWinnerTeamNumber: review.winnerTeamNumberSnapshot,
      reviewedWinnerTeamName: review.winnerTeamNameSnapshot ?? null, reviewedPrice: review.reviewedPrice,
      reviewedWinnerDisplayName: review.winnerDisplayNameSnapshot,
      reason: review.reason, reviewedByAdminId: review.reviewedByAdminId,
      reviewedAt: review.reviewedAt.toISOString()
    };
  }
}
