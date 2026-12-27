/* eslint-disable @typescript-eslint/no-explicit-any -- focused aggregate test doubles */
import { jest } from '@jest/globals';
import { AdminPlayerAuctionsService } from './admin-player-auctions.service.js';

const now = new Date('2026-10-09T12:00:00.000Z');

function harness() {
  const batch: any = {
    id: 'batch-1', leagueId: 'league-1', groupBindingId: 'group-1', name: '秋季拍卖',
    bidChannel: 'WECHAT_GROUP', status: 'DRAFT', currentLotId: null, version: 1, startedAt: null, completedAt: null,
    cancelledAt: null, createdAt: now, updatedAt: now, groupBinding: { displayName: 'CELL 联赛群' },
    lots: []
  };
  const tx: any = {
    $queryRaw: jest.fn(async () => []),
    wechatGroupBinding: { findFirst: jest.fn(async () => ({
      id: 'group-1', leagueId: 'league-1', enabled: true, version: 1,
      capabilities: [{ capability: 'PLAYER_AUCTION' }]
    })) },
    playerAuctionBatch: {
      findFirst: jest.fn(async () => batch), findMany: jest.fn(async () => [batch]),
      create: jest.fn(async ({ data }: any) => Object.assign(batch, data)),
      updateMany: jest.fn(async ({ data }: any) => { Object.assign(batch, data, { version: batch.version + 1 }); return { count: 1 }; })
    },
    playerAuctionLot: {
      deleteMany: jest.fn(async () => ({ count: batch.lots.length })),
      createMany: jest.fn(async ({ data }: any) => { batch.lots = data.map((lot: any, index: number) => ({ id: `lot-${index + 1}`, ...lot, bids: [], review: null, version: 1, status: 'QUEUED', currentPrice: null, currentHighestBidId: null, deadlineAt: null, deadlineEpoch: 0, pausedRemainingMs: null, startedAt: null, closedAt: null, reviewedAt: null })); return { count: data.length }; }),
      findFirst: jest.fn(async () => batch.lots[0] ?? null),
      updateMany: jest.fn(async () => ({ count: 1 }))
    },
    footballPlayer: { findMany: jest.fn(async () => [{ id: 'player-1', nameZh: '车范根', nameEn: 'Cha Bum-Kun', shortName: null, nationality: '韩国', club: null }]) },
    playerCard: { findMany: jest.fn(async () => [{
      id: 'card-1', playerId: 'player-1', cardName: '传奇', position: 'CF', overallRating: 96,
      cardType: 'EPIC', status: 'ACTIVE', publishedAt: now,
      imageUrl: 'https://img.pesdata.net/player.webp'
    }]) },
    leaguePlayerOwnership: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    league: { findUnique: jest.fn(async () => ({ currentSeasonId: 'season-1' })) },
    leagueTeam: { findFirst: jest.fn(async () => ({
      id: 'team-1', leagueId: 'league-1', teamNumber: 1, name: '申花',
      owner: { displayName: '梅西' }
    })) },
    playerAuctionReview: { create: jest.fn(async ({ data }: any) => ({ id: 'review-1', reviewedAt: now, ...data })) }
  };
  const receipts: any = { execute: jest.fn(async (_a: string, _o: string, _k: string, work: any) => work(tx)) };
  const authorization: any = { requireLeagueAccess: jest.fn(async () => undefined) };
  const audit: any = { record: jest.fn(async () => undefined) };
  const state: any = {
    startBatch: jest.fn(), pauseBatch: jest.fn(), resumeBatch: jest.fn()
  };
  const worker: any = { closeDueLot: jest.fn(async () => {
    batch.status = 'COMPLETED';
    batch.currentLotId = null;
    batch.lots[0].status = 'PENDING_REVIEW';
    batch.lots[0].deadlineAt = null;
    return true;
  }) };
  const rosterTransactions: any = { acquireAuctionWithClient: jest.fn(async () => ({ ownership: { id: 'ownership-1' } })) };
  const service = new AdminPlayerAuctionsService(tx, authorization, receipts, audit, state, worker, rosterTransactions);
  return { service, tx, batch, audit, state, worker, rosterTransactions };
}

describe('AdminPlayerAuctionsService', () => {
  it('requires a ready group, reconciled messages and a versioned recovery with an audit reason', async () => {
    const { service, tx, state, batch, audit } = harness();
    batch.status = 'RECOVERY_REQUIRED';
    state.recoverBatch = jest.fn(async () => ({ lotId: 'lot-1' }));
    tx.wechatGroupBinding.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ deviceId: 'device', wechatGroupId: 'g' });
    tx.wechatOutboxMessage = { count: jest.fn<() => Promise<number>>().mockResolvedValueOnce(1).mockResolvedValue(0), create: jest.fn() };
    const run = (key: string) => service.recover('admin-1', 'league-1', batch.id, { expectedVersion: 1, reason: '核对完毕' }, key);
    await expect(run('offline')).rejects.toMatchObject({ code: 'AUCTION_GROUP_INVALID' });
    expect(tx.wechatGroupBinding.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ leagueId: 'league-1', device: expect.objectContaining({
        loginStatus: 'LOGGED_IN', screenLocked: false, circuitStatus: 'CLOSED', lastHeartbeatAt: { gte: expect.any(Date) }
      }) })
    }));
    await expect(run('blocked')).rejects.toMatchObject({ code: 'AUCTION_SEND_UNCERTAIN' });
    expect(state.recoverBatch).not.toHaveBeenCalled();
    await run('available');
    expect(state.recoverBatch).toHaveBeenCalledWith(tx, batch.id, 1);
    expect(tx.wechatOutboxMessage.create).toHaveBeenCalledWith({ data: expect.objectContaining({ deviceId: 'device', targetId: 'g' }) });
    expect(audit.record).toHaveBeenCalledWith(tx, expect.objectContaining({ actorAdminId: 'admin-1', action: 'admin.player-auction.recover', reason: '核对完毕' }));
  });
  it('previews the earliest active nominee and base price on an unbid lot', async () => {
    const { service, tx, batch } = harness();
    batch.lots = [{ id: 'lot-1', displayOrder: 1, batchId: batch.id, nominationId: 'nomination-1',
      footballPlayerId: 'player-1', playerCardId: 'card-1', playerNameSnapshot: '车范根', playerSnapshot: {},
      startingPrice: 20, minimumIncrement: 10, status: 'NO_BID', currentPrice: null, currentHighestBidId: null,
      deadlineAt: null, deadlineEpoch: 1, pausedRemainingMs: null, version: 2, bids: [], review: null,
      startedAt: now, closedAt: now, reviewedAt: null }];
    tx.playerNomination = { findMany: jest.fn(async () => [] as any[])
      .mockResolvedValueOnce([{ id: 'nomination-1', windowId: 'window-1', footballPlayerId: 'player-1', window: { season: { leagueId: 'league-1' } } }])
      .mockResolvedValueOnce([{ windowId: 'window-1', footballPlayerId: 'player-1', leagueTeamId: 'team-2',
        leagueTeam: { status: 'ACTIVE', teamNumber: 2, name: '阿贾克斯', ownerAlias: 'Tidus' } }]) };

    const result = await service.detail('admin-1', 'league-1', batch.id);

    expect(result.lots[0]?.noBidAward).toEqual({
      leagueTeamId: 'team-2', teamNumber: 2, teamName: '阿贾克斯', ownerAlias: 'Tidus', price: 10
    });
  });

  it('awards an unbid nominated player to the earliest active nominator for 10', async () => {
    const { service, tx, batch, rosterTransactions } = harness();
    batch.lots = [{ id: 'lot-1', batchId: batch.id, nominationId: 'nomination-1', footballPlayerId: 'player-1',
      playerCardId: 'card-1', status: 'NO_BID', version: 1, currentPrice: null, currentHighestBid: null,
      startingPrice: 20, minimumIncrement: 10, review: null }];
    tx.playerNomination = {
      findUnique: jest.fn(async () => ({ id: 'nomination-1', windowId: 'window-1', footballPlayerId: 'player-1', window: { season: { leagueId: 'league-1' } } })),
      findFirst: jest.fn(async () => ({ id: 'nomination-2', leagueTeamId: 'team-2', footballPlayerId: 'player-1', withdrawnAt: null }))
    };
    tx.leagueTeam.findFirst.mockResolvedValueOnce({ id: 'team-2', leagueId: 'league-1', status: 'ACTIVE',
      teamNumber: 2, name: '阿贾克斯', owner: { displayName: 'Tidus' } });

    const result = await service.reviewLot('admin-1', 'league-1', batch.id, 'lot-1',
      { decision: 'CONFIRM', expectedVersion: 1 }, 'no-bid-award');

    expect(result.review).toMatchObject({ reviewedWinnerTeamId: 'team-2', reviewedPrice: 10 });
    expect(rosterTransactions.acquireAuctionWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({
      targetLeagueTeamId: 'team-2', amountMinor: 10
    }), 'admin-1');
  });

  it('does not award a nominated no-bid lot after every nomination is withdrawn', async () => {
    const { service, tx, batch, rosterTransactions } = harness();
    batch.lots = [{ id: 'lot-1', batchId: batch.id, nominationId: 'nomination-1', footballPlayerId: 'player-1',
      playerCardId: 'card-1', status: 'NO_BID', version: 1, currentPrice: null, currentHighestBid: null, review: null }];
    tx.playerNomination = {
      findUnique: jest.fn(async () => ({ id: 'nomination-1', windowId: 'window-1', footballPlayerId: 'player-1', window: { season: { leagueId: 'league-1' } } })),
      findFirst: jest.fn(async () => null)
    };

    await expect(service.reviewLot('admin-1', 'league-1', batch.id, 'lot-1',
      { decision: 'CONFIRM', expectedVersion: 1 }, 'no-bid-withdrawn'))
      .rejects.toMatchObject({ code: 'AUCTION_NOMINATION_INELIGIBLE' });
    expect(tx.playerNomination.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { windowId: 'window-1', footballPlayerId: 'player-1', withdrawnAt: null, leagueTeam: { leagueId: 'league-1', status: 'ACTIVE' } },
      orderBy: [{ effectiveSubmittedAt: 'asc' }, { id: 'asc' }]
    }));
    expect(rosterTransactions.acquireAuctionWithClient).not.toHaveBeenCalled();
    expect(tx.playerAuctionReview.create).not.toHaveBeenCalled();
  });

  it('aborts no-bid review if the winning team cannot acquire the player', async () => {
    const { service, tx, batch, rosterTransactions } = harness();
    batch.lots = [{ id: 'lot-1', batchId: batch.id, nominationId: 'nomination-1', footballPlayerId: 'player-1',
      playerCardId: 'card-1', status: 'NO_BID', version: 1, currentPrice: null, currentHighestBid: null, review: null }];
    tx.playerNomination = {
      findUnique: jest.fn(async () => ({ id: 'nomination-1', windowId: 'window-1', footballPlayerId: 'player-1', window: { season: { leagueId: 'league-1' } } })),
      findFirst: jest.fn(async () => ({ id: 'nomination-1', leagueTeamId: 'team-1' }))
    };
    rosterTransactions.acquireAuctionWithClient.mockRejectedValueOnce({ code: 'PLAYER_ALREADY_OWNED' });

    await expect(service.reviewLot('admin-1', 'league-1', batch.id, 'lot-1',
      { decision: 'CONFIRM', expectedVersion: 1 }, 'no-bid-owned'))
      .rejects.toMatchObject({ code: 'PLAYER_ALREADY_OWNED' });
    expect(tx.playerAuctionReview.create).not.toHaveBeenCalled();
    expect(tx.playerAuctionLot.updateMany).not.toHaveBeenCalled();
  });

  it('refreshes an overdue miniprogram batch before showing its admin status', async () => {
    const { service, batch, tx, worker } = harness();
    batch.bidChannel = 'MINIPROGRAM';
    batch.status = 'ACTIVE';
    batch.currentLotId = 'lot-1';
    batch.lots = [{ id: 'lot-1', status: 'ACTIVE', deadlineAt: now, deadlineEpoch: 4, bids: [], review: null }];
    tx.$queryRaw.mockResolvedValueOnce([{ databaseNow: now }]);

    const result = await service.detail('admin-1', 'league-1', 'batch-1');

    expect(result.status).toBe('COMPLETED');
    expect(result.lots[0]?.status).toBe('PENDING_REVIEW');
    expect(worker.closeDueLot).toHaveBeenCalledWith('lot-1', 4);
  });

  it('exposes the full team number, team, and bidder name in the bid audit', async () => {
    const { service, batch } = harness();
    batch.lots = [{
      id: 'lot-1', displayOrder: 1, footballPlayerId: 'player-1', playerCardId: 'card-1',
      playerNameSnapshot: '车范根', playerSnapshot: {}, startingPrice: 50, minimumIncrement: 10,
      status: 'PENDING_REVIEW', currentPrice: 120, currentHighestBidId: 'bid-1', deadlineAt: null,
      deadlineEpoch: 1, pausedRemainingMs: null, version: 2, startedAt: now, closedAt: now,
      reviewedAt: null, review: null, bids: [{ id: 'bid-1', leagueTeamId: 'team-1', userId: 'user-1',
        leagueTeam: { teamNumber: 1, name: '阿哈尔' }, user: { displayName: '小宣' },
        source: 'MINIPROGRAM', amount: 120, result: 'VALID', rejectionReason: null,
        wechatMessageId: null, wechatSortKey: null, wechatSentAt: null, submittedAt: now, receivedAt: now }]
    }];
    const result = await service.detail('admin-1', 'league-1', 'batch-1');
    expect(result.lots[0]?.bids[0]).toMatchObject({ teamNumber: 1, teamName: '阿哈尔', bidderDisplayName: '小宣' });
  });

  it('enforces league-scoped enabled group bindings when creating a draft', async () => {
    const { service, tx } = harness();
    tx.wechatGroupBinding.findFirst.mockResolvedValueOnce(null);
    await expect(service.create('admin-1', 'league-1', {
      groupBindingId: 'other-group', name: '拍卖', bidChannel: 'WECHAT_GROUP', expectedVersion: 0
    }, 'create-1')).rejects.toMatchObject({ code: 'AUCTION_GROUP_INVALID' });
  });

  it('rejects an enabled query-only group when creating a draft', async () => {
    const { service, tx } = harness();
    const queryOnlyGroup = {
      id: 'group-1', leagueId: 'league-1', enabled: true, version: 1,
      capabilities: [{ capability: 'SCHEDULE_QUERY' }]
    };
    tx.wechatGroupBinding.findFirst.mockImplementationOnce(async ({ where }: any) =>
      queryOnlyGroup.capabilities.some((item) => item.capability === where.capabilities.some.capability)
        ? queryOnlyGroup
        : null
    );

    await expect(service.create('admin-1', 'league-1', {
      groupBindingId: 'group-1', name: '拍卖', bidChannel: 'WECHAT_GROUP', expectedVersion: 1
    }, 'create-query-only')).rejects.toMatchObject({ code: 'AUCTION_GROUP_INVALID' });
    expect(tx.wechatGroupBinding.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'group-1',
        leagueId: 'league-1',
        enabled: true,
        capabilities: { some: { capability: 'PLAYER_AUCTION' } }
      }
    });
  });

  it('creates and prepares a miniprogram batch without a WeChat group', async () => {
    const { service, tx, batch } = harness();
    batch.bidChannel = 'MINIPROGRAM';
    batch.groupBindingId = null;
    batch.groupBinding = null;
    batch.lots = [{ id: 'lot-1', bids: [], review: null }];
    await expect(service.create('admin-1', 'league-1', {
      groupBindingId: null, name: '小程序拍卖', bidChannel: 'MINIPROGRAM'
    }, 'create-miniprogram')).resolves.toMatchObject({ groupBindingId: null, bidChannel: 'MINIPROGRAM' });
    expect(tx.wechatGroupBinding.findFirst).not.toHaveBeenCalled();
    expect(tx.playerAuctionBatch.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ groupBindingId: null, bidChannel: 'MINIPROGRAM' })
    }));

    tx.playerAuctionBatch.findFirst
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(batch);
    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'prepare-miniprogram'))
      .resolves.toMatchObject({ groupBindingId: null, bidChannel: 'MINIPROGRAM' });
    expect(tx.wechatGroupBinding.findFirst).not.toHaveBeenCalled();
  });

  it('replaces draft lots with validated player/card snapshots in contiguous order', async () => {
    const { service, tx, batch } = harness();
    await service.replaceLots('admin-1', 'league-1', 'batch-1', {
      expectedVersion: 1,
      lots: [{ playerId: 'player-1', playerCardId: 'card-1', displayOrder: 1, startingPrice: 50, minimumIncrement: 10 }]
    }, 'lots-1');
    expect(tx.playerAuctionLot.createMany).toHaveBeenCalled();
    expect(batch.lots[0]).toMatchObject({
      playerNameSnapshot: '车范根',
      playerCardId: 'card-1',
      startingPrice: 50,
      minimumIncrement: 10,
      playerSnapshot: {
        card: {
          id: 'card-1',
          imageUrl: 'https://img.pesdata.net/player.webp',
          cardName: '传奇',
          position: 'CF',
          overallRating: 96,
          cardType: 'EPIC'
        }
      }
    });
  });

  it('rejects an already owned player in an ordinary draft lot', async () => {
    const { service, tx } = harness();
    tx.leaguePlayerOwnership.findFirst.mockResolvedValueOnce({ footballPlayerId: 'player-1' });

    await expect(service.replaceLots('admin-1', 'league-1', 'batch-1', {
      expectedVersion: 1,
      lots: [{ playerId: 'player-1', playerCardId: 'card-1', displayOrder: 1, startingPrice: 50, minimumIncrement: 10 }]
    }, 'owned-lot')).rejects.toMatchObject({ code: 'AUCTION_PLAYER_ALREADY_OWNED' });
    expect(tx.playerAuctionLot.createMany).not.toHaveBeenCalled();
  });

  it('rechecks ordinary draft lots when preparing after another team signs the player', async () => {
    const { service, tx, batch } = harness();
    batch.bidChannel = 'MINIPROGRAM';
    batch.groupBindingId = null;
    batch.lots = [{ id: 'lot-1', footballPlayerId: 'player-1', nominationId: null, bids: [], review: null }];
    tx.leaguePlayerOwnership.findFirst.mockResolvedValueOnce({ footballPlayerId: 'player-1' });

    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'owned-prepare'))
      .rejects.toMatchObject({ code: 'AUCTION_PLAYER_ALREADY_OWNED' });
    expect(tx.playerAuctionBatch.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a lot without a concrete active published card for its player', async () => {
    const missing = harness();
    await expect(missing.service.replaceLots('admin-1', 'league-1', 'batch-1', {
      expectedVersion: 1,
      lots: [{ playerId: 'player-1', playerCardId: undefined as any, displayOrder: 1, startingPrice: 50, minimumIncrement: 10 }]
    }, 'lots-missing-card')).rejects.toMatchObject({ code: 'AUCTION_CARD_INVALID' });

    for (const card of [
      { id: 'card-1', playerId: 'other-player', status: 'ACTIVE', publishedAt: now },
      { id: 'card-1', playerId: 'player-1', status: 'INACTIVE', publishedAt: now },
      { id: 'card-1', playerId: 'player-1', status: 'ACTIVE', publishedAt: null }
    ]) {
      const invalid = harness();
      invalid.tx.playerCard.findMany.mockResolvedValueOnce([card]);
      await expect(invalid.service.replaceLots('admin-1', 'league-1', 'batch-1', {
        expectedVersion: 1,
        lots: [{ playerId: 'player-1', playerCardId: 'card-1', displayOrder: 1, startingPrice: 50, minimumIncrement: 10 }]
      }, `lots-invalid-${card.status}-${String(card.publishedAt)}`)).rejects.toMatchObject({ code: 'AUCTION_CARD_INVALID' });
    }
  });

  it('rejects edits outside draft state and optimistic version conflicts', async () => {
    const { service, batch, tx } = harness();
    batch.status = 'READY';
    await expect(service.update('admin-1', 'league-1', 'batch-1', {
      name: '新名字', bidChannel: 'MINIPROGRAM', expectedVersion: 1
    }, 'update-1')).rejects.toMatchObject({ code: 'AUCTION_DRAFT_REQUIRED' });
    batch.status = 'DRAFT';
    tx.playerAuctionBatch.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.update('admin-1', 'league-1', 'batch-1', {
      name: '新名字', bidChannel: 'MINIPROGRAM', expectedVersion: 1
    }, 'update-2')).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('detaches a draft from WeChat when it switches to the miniprogram channel', async () => {
    const { service, batch, tx } = harness();
    tx.playerAuctionBatch.findFirst
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce({ ...batch, bidChannel: 'MINIPROGRAM', groupBindingId: null, groupBinding: null });

    await expect(service.update('admin-1', 'league-1', 'batch-1', {
      name: '小程序拍卖', bidChannel: 'MINIPROGRAM', groupBindingId: null, expectedVersion: 1
    }, 'update-miniprogram')).resolves.toMatchObject({ bidChannel: 'MINIPROGRAM', groupBindingId: null });
    expect(tx.playerAuctionBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ bidChannel: 'MINIPROGRAM', groupBindingId: null })
    }));
  });

  it('prepares only a non-empty batch and rejects another unresolved batch for the league', async () => {
    const { service, tx, batch } = harness();
    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'prepare-1'))
      .rejects.toMatchObject({ code: 'AUCTION_LOTS_REQUIRED' });
    batch.lots = [{ id: 'lot-1', bids: [], review: null }];
    tx.playerAuctionBatch.findFirst
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce({ id: 'batch-other' });
    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'prepare-2'))
      .rejects.toMatchObject({ code: 'AUCTION_LEAGUE_BUSY' });
  });

  it('revalidates auction capability before preparing a stale draft', async () => {
    const { service, tx, batch } = harness();
    batch.lots = [{ id: 'lot-1' }];
    tx.wechatGroupBinding.findFirst.mockResolvedValueOnce(null);

    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'prepare-stale'))
      .rejects.toMatchObject({ code: 'AUCTION_GROUP_INVALID' });
    expect(tx.wechatGroupBinding.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'group-1',
        leagueId: 'league-1',
        enabled: true,
        capabilities: { some: { capability: 'PLAYER_AUCTION' } }
      },
      select: { id: true }
    });
  });

  it('checks league-wide unresolved batches rather than only the selected group', async () => {
    const { service, tx, batch } = harness();
    batch.groupBindingId = 'group-2';
    batch.lots = [{ id: 'lot-1', bids: [], review: null }];
    tx.wechatGroupBinding.findFirst.mockResolvedValueOnce({ id: 'group-2' });
    tx.playerAuctionBatch.findFirst
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(batch);

    await expect(service.prepare('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'prepare-group-b'))
      .resolves.toMatchObject({ id: 'batch-1' });
    expect(tx.playerAuctionBatch.findFirst).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({ leagueId: 'league-1' })
    }));
  });

  it('delegates idempotent admin lifecycle controls to the shared state machine', async () => {
    const { service, state, batch, tx } = harness();
    batch.status = 'READY';
    batch.lots = [{ id: 'lot-1', displayOrder: 1, playerNameSnapshot: '测试球员', playerSnapshot: {},
      startingPrice: 50, minimumIncrement: 10, bids: [], review: null }];
    state.startBatch.mockResolvedValue({ lotId: 'lot-1' });
    tx.wechatGroupBinding.findFirst.mockResolvedValue({ deviceId: 'cloud', wechatGroupId: 'test@chatroom' });
    tx.wechatOutboxMessage = { createMany: jest.fn() };
    await service.start('admin-1', 'league-1', 'batch-1', { expectedVersion: 1 }, 'start-1');
    expect(state.startBatch).toHaveBeenCalledWith(expect.anything(), 'batch-1', 1);
    expect(tx.wechatOutboxMessage.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      deviceId: 'cloud', targetId: 'test@chatroom', text: expect.stringContaining('测试球员')
    })] });

    batch.status = 'ACTIVE';
    await service.pause('admin-1', 'league-1', 'batch-1', { expectedVersion: 2 }, 'pause-1');
    expect(state.pauseBatch).toHaveBeenCalledWith(expect.anything(), 'batch-1', 2);

    batch.status = 'PAUSED';
    await service.resume('admin-1', 'league-1', 'batch-1', { expectedVersion: 3 }, 'resume-1');
    expect(state.resumeBatch).toHaveBeenCalledWith(expect.anything(), 'batch-1', 3);
  });

  it('reviews pending results without mutating the immutable computed winner', async () => {
    const { service, tx, batch } = harness();
    batch.status = 'ACTIVE';
    batch.lots = [{
      id: 'lot-1', batchId: 'batch-1', playerCardId: 'card-1', status: 'PENDING_REVIEW', version: 3,
      currentPrice: 120, currentHighestBid: { leagueTeamId: 'team-1', leagueTeam: { name: '申花' } }
    }];
    const result = await service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'ADJUST', expectedVersion: 3, reviewedTeamId: 'team-1', reviewedPrice: 130, reason: '人工核对'
    }, 'review-1');
    expect(tx.playerAuctionReview.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      computedWinnerTeamId: 'team-1', computedPrice: 120, reviewedPrice: 130,
      winnerTeamNumberSnapshot: 1,
      winnerTeamNameSnapshot: '申花',
      winnerDisplayNameSnapshot: '梅西'
    }) }));
    expect(result.review.computedPrice).toBe(120);
  });

  it('snapshots the confirmed winner identity independently from later team edits', async () => {
    const { service, tx, batch, rosterTransactions } = harness();
    batch.status = 'ACTIVE';
    batch.lots = [{
      id: 'lot-1', batchId: 'batch-1', playerCardId: 'card-1', status: 'PENDING_REVIEW', version: 3,
      currentPrice: 120, currentHighestBid: { leagueTeamId: 'team-1', leagueTeam: { name: '新队名' } }
    }];

    await service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'CONFIRM', expectedVersion: 3
    }, 'review-confirm');

    expect(tx.leagueTeam.findFirst).toHaveBeenCalledWith({
      where: { id: 'team-1', leagueId: 'league-1', status: 'ACTIVE' },
      include: { owner: { select: { displayName: true } } }
    });
    expect(tx.playerAuctionReview.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        winnerTeamNumberSnapshot: 1,
        winnerTeamNameSnapshot: '申花',
        winnerDisplayNameSnapshot: '梅西'
      })
    }));
    expect(rosterTransactions.acquireAuctionWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({
      seasonId: 'season-1', targetLeagueTeamId: 'team-1', playerCardId: 'card-1', amountMinor: 120
    }), 'admin-1');
  });

  it('does not confirm or charge a winning lot when the roster cannot accept the player', async () => {
    const { service, tx, batch, rosterTransactions } = harness();
    batch.lots = [{ id: 'lot-1', batchId: 'batch-1', playerCardId: 'card-1', status: 'PENDING_REVIEW', version: 3,
      currentPrice: 120, currentHighestBid: { leagueTeamId: 'team-1', leagueTeam: { name: '申花' } } }];
    rosterTransactions.acquireAuctionWithClient.mockRejectedValueOnce({ code: 'TEAM_ROSTER_FULL' });

    await expect(service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'CONFIRM', expectedVersion: 3
    }, 'review-roster-full')).rejects.toMatchObject({ code: 'TEAM_ROSTER_FULL' });
    expect(tx.playerAuctionReview.create).not.toHaveBeenCalled();
    expect(tx.playerAuctionLot.updateMany).not.toHaveBeenCalled();
  });

  it('confirms a no-bid result without changing the automatically active next lot', async () => {
    const { service, tx, batch } = harness();
    batch.status = 'ACTIVE';
    batch.currentLotId = 'lot-2';
    batch.lots = [{
      id: 'lot-1', batchId: 'batch-1', status: 'NO_BID', version: 3,
      currentPrice: null, currentHighestBid: null, review: null
    }];

    const result = await service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'CONFIRM', expectedVersion: 3
    }, 'review-no-bid-confirm');

    expect(tx.playerAuctionReview.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      decision: 'CONFIRM', computedWinnerTeamId: null, computedPrice: null,
      reviewedWinnerTeamId: null, reviewedPrice: null
    }) }));
    expect(tx.playerAuctionLot.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'NO_BID' }),
      data: expect.objectContaining({ status: 'REVIEWED' })
    }));
    expect(result).toMatchObject({ lotId: 'lot-1', status: 'REVIEWED' });
    expect(batch.currentLotId).toBe('lot-2');
    expect(tx.playerAuctionBatch.updateMany).not.toHaveBeenCalled();
  });

  it('allows voiding a no-bid result but rejects adjusting one', async () => {
    const voidHarness = harness();
    voidHarness.batch.lots = [{
      id: 'lot-1', batchId: 'batch-1', status: 'NO_BID', version: 4,
      currentPrice: null, currentHighestBid: null, review: null
    }];

    await expect(voidHarness.service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'VOID', expectedVersion: 4, reason: '球员资料错误'
    }, 'review-no-bid-void')).resolves.toMatchObject({ status: 'VOID' });

    const adjustHarness = harness();
    adjustHarness.batch.lots = [{
      id: 'lot-1', batchId: 'batch-1', status: 'NO_BID', version: 4,
      currentPrice: null, currentHighestBid: null, review: null
    }];
    await expect(adjustHarness.service.reviewLot('admin-1', 'league-1', 'batch-1', 'lot-1', {
      decision: 'ADJUST', expectedVersion: 4, reviewedTeamId: 'team-1', reviewedPrice: 100, reason: '人工调整'
    }, 'review-no-bid-adjust')).rejects.toMatchObject({ code: 'AUCTION_REVIEW_NOT_ALLOWED' });
  });
});
