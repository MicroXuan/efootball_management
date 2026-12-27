import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AcquirePlayerRequestSchema,
  EmergencyCorrectRosterRequestSchema,
  ReleasePlayerRequestSchema,
  TransferPlayerRequestSchema,
  UpgradePlayerCardRequestSchema,
  UpdateRosterLifecycleRequestSchema,
  type AcquirePlayerRequest,
  type EmergencyCorrectRosterRequest,
  type ReleasePlayerRequest,
  type RosterMutationOwnership,
  type RosterMutationResponse,
  type TransferCostPreview,
  type TransferPlayerRequest,
  type UpdateRosterLifecycleRequest,
  type UpgradePlayerCardRequest
} from '@efm/contracts';
import { AdminAuthorizationService } from '../admin/admin-authorization.service.js';
import { AdminMutationReceiptService } from '../admin/admin-mutation-receipt.service.js';
import { AuditLogService } from '../admin/audit-log.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { PlayerBuildsService } from '../player-builds/player-builds.service.js';
import { LeagueRosterError } from './league-roster.errors.js';
import { RosterLockRepository } from './roster-lock.repository.js';
import { SalaryRulesService } from './salary-rules.service.js';
import { TeamSalaryCapService } from './team-salary-cap.service.js';
import { TransferWindowsService } from './transfer-windows.service.js';
import { TransactionFeesService } from '../league-economy/transaction-fees.service.js';
import { ValuationSnapshotsService } from '../player-valuations/valuation-snapshots.service.js';
import { LeagueVisibilityService } from '../league-visibility/league-visibility.service.js';

const MAX_ROSTER_SIZE = 25;
type AppliedTransactionFee = {
  valuationSnapshotMinor: number | null;
  transactionFeeMinor: number;
  transactionFeeRuleVersionId: string | null;
};

class TransferPreviewRollback extends Error {
  constructor(readonly cost: TransferCostPreview) { super('Rollback transfer preview'); }
}

@Injectable()
export class RosterTransactionsService {
  private readonly visibility: LeagueVisibilityService;
  private readonly teamSalaryCaps: TeamSalaryCapService;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AdminAuthorizationService) private readonly authorization: AdminAuthorizationService,
    @Inject(AdminMutationReceiptService) private readonly receipts: AdminMutationReceiptService,
    @Inject(AuditLogService) private readonly audit: AuditLogService,
    @Inject(SalaryRulesService) private readonly salaryRules: SalaryRulesService,
    @Inject(TransferWindowsService) private readonly transferWindows: TransferWindowsService,
    @Inject(RosterLockRepository) private readonly locks: RosterLockRepository,
    @Inject(TransactionFeesService) private readonly transactionFees: TransactionFeesService,
    @Inject(ValuationSnapshotsService) private readonly valuationSnapshots: ValuationSnapshotsService,
    @Inject(PlayerBuildsService) private readonly playerBuilds: PlayerBuildsService,
    @Optional() @Inject(LeagueVisibilityService) visibility?: LeagueVisibilityService,
    @Optional() @Inject(TeamSalaryCapService) teamSalaryCaps?: TeamSalaryCapService
  ) {
    this.visibility = visibility ?? new LeagueVisibilityService(prisma);
    this.teamSalaryCaps = teamSalaryCaps ?? new TeamSalaryCapService();
  }

  async acquire(raw: AcquirePlayerRequest, adminId: string, at = new Date()) {
    const input = AcquirePlayerRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    await this.visibility.requireVisible({ type: 'TEAM', id: input.targetLeagueTeamId });
    const scope = await this.loadScope(input.seasonId, input.targetLeagueTeamId);
    await this.authorization.requireLeagueManager(adminId, scope.leagueId);

    try {
      return await this.receipts.execute(adminId, 'ROSTER_PLAYER_ACQUIRE', input.idempotencyKey,
        async (tx) => this.acquireWithClient(tx, input, adminId, at, true), input);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw this.playerAlreadyOwned();
      }
      throw error;
    }
  }

  async acquireAuctionWithClient(tx: Prisma.TransactionClient, raw: AcquirePlayerRequest, adminId: string, at = new Date()) {
    const input = AcquirePlayerRequestSchema.parse(raw);
    try {
      return await this.acquireWithClient(tx, input, adminId, at, false);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw this.playerAlreadyOwned();
      }
      throw error;
    }
  }

  private async acquireWithClient(
    tx: Prisma.TransactionClient,
    input: AcquirePlayerRequest,
    adminId: string,
    at: Date,
    checkTransferWindow: boolean
  ) {
    await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
    await this.locks.lockTeam(tx, input.targetLeagueTeamId);
    const lockedScope = await this.loadScopeWithClient(
      tx,
      input.seasonId,
      input.targetLeagueTeamId
    );
    if (checkTransferWindow) await this.transferWindows.requireAllowedWithClient(tx, input.seasonId, 'BUY', at);

    const build = await this.playerBuilds.resolveOrDeriveWithClient(tx, input.playerCardId);
    if (!build) {
      throw new LeagueRosterError(
        'PLAYER_AUTO_BUILD_MISSING',
        'The selected player card has no automatic build',
        422
      );
    }
    const footballPlayerId = build.playerCard.playerId;
    await this.locks.lockOwnership(tx, lockedScope.leagueId, footballPlayerId);
    const existing = await tx.leaguePlayerOwnership.findUnique({
      where: {
        leagueId_footballPlayerId: { leagueId: lockedScope.leagueId, footballPlayerId }
      }
    });
    if (existing?.status === 'ACTIVE') {
      throw this.playerAlreadyOwned(existing.leagueTeamId);
    }

    const roster = await tx.leaguePlayerOwnership.aggregate({
      where: { leagueTeamId: input.targetLeagueTeamId, status: 'ACTIVE' },
      _count: { _all: true },
      _sum: { salaryMinor: true }
    });
    if (roster._count._all >= MAX_ROSTER_SIZE) {
      throw new LeagueRosterError(
        'TEAM_ROSTER_FULL',
        `A team may register at most ${MAX_ROSTER_SIZE} players`,
        409,
        { rosterCount: roster._count._all, rosterLimit: MAX_ROSTER_SIZE }
      );
    }

    const quote = await this.salaryRules.quoteWithClient(
      tx,
      lockedScope.leagueId,
      build.maxOverall,
      at
    );
    const currentSalaryMinor = roster._sum.salaryMinor ?? 0;
    const projectedSalaryMinor = currentSalaryMinor + quote.salaryMinor;
    const salaryCapMinor = await this.teamSalaryCaps.requireWithClient(tx, input.targetLeagueTeamId);
    if (projectedSalaryMinor > salaryCapMinor) {
      throw new LeagueRosterError(
        'TEAM_SALARY_CAP_EXCEEDED',
        'The acquisition would exceed the team salary cap',
        409,
        {
          currentSalaryMinor,
          playerSalaryMinor: quote.salaryMinor,
          projectedSalaryMinor,
          salaryCapMinor
        }
      );
    }

    const ownership = existing
      ? await tx.leaguePlayerOwnership.update({
        where: { id: existing.id },
        data: {
          leagueTeamId: input.targetLeagueTeamId,
          currentPlayerCardId: input.playerCardId,
          maxOverallSnapshot: build.maxOverall,
          birdBaselineOverall: build.maxOverall,
          birdDiscountApplied: false,
          salaryRuleVersionId: quote.salaryRuleVersionId,
          salaryMinor: quote.salaryMinor,
          acquiredAt: at,
          status: 'ACTIVE',
          version: { increment: 1 }
        }
      })
      : await tx.leaguePlayerOwnership.create({
        data: {
          leagueId: lockedScope.leagueId,
          leagueTeamId: input.targetLeagueTeamId,
          footballPlayerId,
          currentPlayerCardId: input.playerCardId,
          maxOverallSnapshot: build.maxOverall,
          birdBaselineOverall: build.maxOverall,
          birdDiscountApplied: false,
          salaryRuleVersionId: quote.salaryRuleVersionId,
          salaryMinor: quote.salaryMinor,
          acquiredAt: at
        }
      });
    const transaction = await tx.rosterTransaction.create({
      data: {
        leagueId: lockedScope.leagueId,
        seasonId: input.seasonId,
        type: 'BUY',
        footballPlayerId,
        targetLeagueTeamId: input.targetLeagueTeamId,
        newPlayerCardId: input.playerCardId,
        newSalaryMinor: quote.salaryMinor,
        amountMinor: input.amountMinor,
        reason: input.reason,
        createdByAdminId: adminId,
        createdAt: at
      }
    });
    await tx.financeLedgerEntry.create({
      data: {
        leagueId: lockedScope.leagueId,
        leagueTeamId: input.targetLeagueTeamId,
        seasonId: input.seasonId,
        rosterTransactionId: transaction.id,
        direction: 'DEBIT',
        type: 'PLAYER_PURCHASE',
        amountMinor: input.amountMinor,
        note: input.reason,
        createdAt: at
      }
    });
    await this.audit.record(tx, {
      actorAdminId: adminId,
      leagueId: lockedScope.leagueId,
      action: 'ROSTER_PLAYER_ACQUIRED',
      resourceType: 'LEAGUE_PLAYER_OWNERSHIP',
      resourceId: ownership.id,
      reason: input.reason,
      metadata: {
        seasonId: input.seasonId,
        leagueTeamId: input.targetLeagueTeamId,
        footballPlayerId,
        playerCardId: input.playerCardId,
        amountMinor: input.amountMinor
      }
    });
    await this.setRosterStatus(
      tx,
      input.targetLeagueTeamId,
      projectedSalaryMinor,
      salaryCapMinor
    );

    return this.result(ownership, transaction, {
      rosterCount: roster._count._all + 1,
      salaryMinor: projectedSalaryMinor,
      salaryCapMinor
    });
  }

  async release(raw: ReleasePlayerRequest, adminId: string, at = new Date()) {
    const input = ReleasePlayerRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'OWNERSHIP', id: input.ownershipId });
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    const current = await this.prisma.leaguePlayerOwnership.findUnique({
      where: { id: input.ownershipId }
    });
    if (!current) {
      throw new LeagueRosterError('ROSTER_ENTRY_NOT_FOUND', 'Roster entry was not found', 404);
    }
    const season = await this.prisma.leagueSeason.findUnique({ where: { id: input.seasonId } });
    if (!season || season.leagueId !== current.leagueId) {
      throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Season and roster entry differ', 409);
    }
    await this.authorization.requireLeagueManager(adminId, current.leagueId);

    return this.receipts.execute(adminId, 'ROSTER_PLAYER_RELEASE', input.idempotencyKey,
      async (tx) => {
        await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
        await this.locks.lockTeam(tx, current.leagueTeamId);
        await this.locks.lockOwnership(tx, current.leagueId, current.footballPlayerId);
        await this.transferWindows.requireAllowedWithClient(tx, input.seasonId, 'SELL', at);
        const locked = await tx.leaguePlayerOwnership.findUnique({ where: { id: input.ownershipId } });
        if (!locked) {
          throw new LeagueRosterError('ROSTER_ENTRY_NOT_FOUND', 'Roster entry was not found', 404);
        }
        if (locked.status !== 'ACTIVE') {
          throw new LeagueRosterError('ROSTER_ENTRY_NOT_ACTIVE', 'Roster entry is not active', 409);
        }
        if (locked.version !== input.expectedVersion) {
          throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry has changed', 409, {
            currentVersion: locked.version
          });
        }

        const ownership = await tx.leaguePlayerOwnership.update({
          where: { id: locked.id },
          data: { status: 'RELEASED', birdDiscountApplied: false, version: { increment: 1 } }
        });
        const transaction = await tx.rosterTransaction.create({
          data: {
            leagueId: locked.leagueId,
            seasonId: input.seasonId,
            type: input.amountMinor === null ? 'RELEASE' : 'SELL',
            footballPlayerId: locked.footballPlayerId,
            sourceLeagueTeamId: locked.leagueTeamId,
            oldPlayerCardId: locked.currentPlayerCardId,
            oldSalaryMinor: locked.salaryMinor,
            amountMinor: input.amountMinor,
            reason: input.reason,
            createdByAdminId: adminId,
            createdAt: at
          }
        });
        if (input.amountMinor !== null) {
          await tx.financeLedgerEntry.create({
            data: {
              leagueId: locked.leagueId,
              leagueTeamId: locked.leagueTeamId,
              seasonId: input.seasonId,
              rosterTransactionId: transaction.id,
              direction: 'CREDIT',
              type: 'PLAYER_SALE',
              amountMinor: input.amountMinor,
              note: input.reason,
              createdAt: at
            }
          });
        }
        await this.audit.record(tx, {
          actorAdminId: adminId,
          leagueId: locked.leagueId,
          action: input.amountMinor === null ? 'ROSTER_PLAYER_RELEASED' : 'ROSTER_PLAYER_SOLD',
          resourceType: 'LEAGUE_PLAYER_OWNERSHIP',
          resourceId: locked.id,
          reason: input.reason,
          metadata: { seasonId: input.seasonId, amountMinor: input.amountMinor }
        });
        const roster = await tx.leaguePlayerOwnership.aggregate({
          where: { leagueTeamId: locked.leagueTeamId, status: 'ACTIVE' },
          _count: { _all: true },
          _sum: { salaryMinor: true }
        });
        const salaryCapMinor = await this.teamSalaryCaps.readWithClient(tx, locked.leagueTeamId) ?? 0;
        await this.setRosterStatus(
          tx,
          locked.leagueTeamId,
          roster._sum.salaryMinor ?? 0,
          salaryCapMinor
        );
        return this.result(ownership, transaction, {
          rosterCount: roster._count._all,
          salaryMinor: roster._sum.salaryMinor ?? 0,
          salaryCapMinor
        });
      }, input);
  }

  private async authorizeTransfer(raw: TransferPlayerRequest, adminId: string) {
    const input = TransferPlayerRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'OWNERSHIP', id: input.ownershipId });
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    await this.visibility.requireVisible({ type: 'TEAM', id: input.targetLeagueTeamId });
    const current = await this.loadOwnership(input.ownershipId, input.seasonId);
    await this.loadScope(input.seasonId, input.targetLeagueTeamId);
    await this.authorization.requireLeagueManager(adminId, current.leagueId);
    await this.authorizeManualFee(adminId, input.manualTransactionFeeMinor);
    return input;
  }

  async previewTransfer(raw: TransferPlayerRequest, adminId: string, at = new Date()) {
    const input = await this.authorizeTransfer(raw, adminId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const { cost } = await this.prepareTransfer(tx, input, at);
        // Even valuation snapshot synchronization must leave no writes during preview.
        throw new TransferPreviewRollback(cost);
      });
    } catch (error) {
      if (error instanceof TransferPreviewRollback) return error.cost;
      throw error;
    }
  }

  async transfer(raw: TransferPlayerRequest, adminId: string, at = new Date()) {
    const input = await this.authorizeTransfer(raw, adminId);
    return this.receipts.execute(adminId, 'ROSTER_PLAYER_TRANSFER', input.idempotencyKey,
      (tx) => this.transferWithClient(tx, input, adminId, at), input);
  }

  private async prepareTransfer(tx: Prisma.TransactionClient, input: TransferPlayerRequest, at: Date) {
    const current = await tx.leaguePlayerOwnership.findUniqueOrThrow({ where: { id: input.ownershipId } });
    const targetScope = await this.loadScopeWithClient(tx, input.seasonId, input.targetLeagueTeamId);
    if (current.leagueId !== targetScope.leagueId) {
      throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Transfer teams belong to different leagues', 409);
    }
    await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
    await this.locks.lockTeams(tx, [current.leagueTeamId, input.targetLeagueTeamId]);
    await this.locks.lockOwnership(tx, current.leagueId, current.footballPlayerId);
    await this.transferWindows.requireAllowedWithClient(tx, input.seasonId, 'TRANSFER', at);
    const locked = await tx.leaguePlayerOwnership.findUniqueOrThrow({
      where: { id: input.ownershipId }
    });
    this.assertMutableOwnership(locked, input.expectedVersion);
    if (locked.leagueTeamId !== current.leagueTeamId) {
      throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry team has changed', 409);
    }
    if (locked.leagueTeamId === input.targetLeagueTeamId) {
      throw new LeagueRosterError('ROSTER_TRANSFER_SAME_TEAM', 'Target team must be different', 409);
    }

    const targetRoster = await this.rosterAggregate(tx, input.targetLeagueTeamId);
    if (targetRoster.rosterCount >= MAX_ROSTER_SIZE) {
      throw new LeagueRosterError('TEAM_ROSTER_FULL', 'Target team roster is full', 409, {
        rosterCount: targetRoster.rosterCount,
        rosterLimit: MAX_ROSTER_SIZE
      });
    }
    const quote = await this.salaryRules.quoteWithClient(
      tx,
      locked.leagueId,
      locked.maxOverallSnapshot,
      at
    );
    const projectedSalaryMinor = targetRoster.salaryMinor + quote.salaryMinor;
    const targetSalaryCapMinor = await this.teamSalaryCaps.requireWithClient(tx, input.targetLeagueTeamId);
    const sourceSalaryCapMinor = await this.teamSalaryCaps.readWithClient(tx, locked.leagueTeamId) ?? 0;
    if (projectedSalaryMinor > targetSalaryCapMinor) {
      throw this.salaryCapExceeded(
        targetRoster.salaryMinor,
        quote.salaryMinor,
        projectedSalaryMinor,
        targetSalaryCapMinor
      );
    }

    const fee = input.amountMinor === null ? null : await this.feeQuote(
      tx, locked.leagueId, locked.footballPlayerId, input.manualTransactionFeeMinor, at
    );
    const cost = {
      transactionFeeMinor: fee?.transactionFeeMinor ?? 0, newSalaryMinor: quote.salaryMinor,
      projectedSalaryMinor, salaryCapMinor: targetSalaryCapMinor
    };
    return { locked, targetRoster, quote, projectedSalaryMinor, targetSalaryCapMinor, sourceSalaryCapMinor, fee, cost };
  }

  async transferWithClient(tx: Prisma.TransactionClient, input: TransferPlayerRequest, adminId: string, at = new Date()) {
        const { locked, targetRoster, quote, projectedSalaryMinor, targetSalaryCapMinor, sourceSalaryCapMinor, fee, cost }
          = await this.prepareTransfer(tx, input, at);
        const expected = input.expectedCost;
        if (expected && (Object.keys(cost) as (keyof TransferCostPreview)[]).some(key => expected[key] !== cost[key])) {
          throw new LeagueRosterError('TRANSFER_COST_CHANGED', 'Transfer cost changed, please preview again', 409);
        }
        const ownership = await tx.leaguePlayerOwnership.update({
          where: { id: locked.id },
          data: {
            leagueTeamId: input.targetLeagueTeamId,
            birdBaselineOverall: locked.maxOverallSnapshot,
            birdDiscountApplied: false,
            salaryRuleVersionId: quote.salaryRuleVersionId,
            salaryMinor: quote.salaryMinor,
            version: { increment: 1 }
          }
        });
        const transaction = await tx.rosterTransaction.create({
          data: {
            leagueId: locked.leagueId,
            seasonId: input.seasonId,
            type: 'TRANSFER',
            footballPlayerId: locked.footballPlayerId,
            sourceLeagueTeamId: locked.leagueTeamId,
            targetLeagueTeamId: input.targetLeagueTeamId,
            oldPlayerCardId: locked.currentPlayerCardId,
            newPlayerCardId: locked.currentPlayerCardId,
            oldSalaryMinor: locked.salaryMinor,
            newSalaryMinor: quote.salaryMinor,
            amountMinor: input.amountMinor,
            valuationSnapshotMinor: fee?.valuationSnapshotMinor ?? null,
            transactionFeeMinor: fee?.transactionFeeMinor ?? null,
            transactionFeeRuleVersionId: fee?.transactionFeeRuleVersionId ?? null,
            reason: input.reason,
            createdByAdminId: adminId,
            createdAt: at
          }
        });
        if (input.amountMinor !== null) {
          await Promise.all([
            tx.financeLedgerEntry.create({
              data: {
                leagueId: locked.leagueId,
                leagueTeamId: locked.leagueTeamId,
                seasonId: input.seasonId,
                rosterTransactionId: transaction.id,
                direction: 'CREDIT',
                type: 'PLAYER_TRANSFER',
                amountMinor: input.amountMinor,
                note: input.reason,
                createdAt: at
              }
            }),
            tx.financeLedgerEntry.create({
              data: {
                leagueId: locked.leagueId,
                leagueTeamId: input.targetLeagueTeamId,
                seasonId: input.seasonId,
                rosterTransactionId: transaction.id,
                direction: 'DEBIT',
                type: 'PLAYER_TRANSFER',
                amountMinor: input.amountMinor,
                note: input.reason,
                createdAt: at
              }
            })
          ]);
          await this.writeFeeLedger(tx, input.targetLeagueTeamId, input.seasonId, transaction.id, fee, input.reason, at);
        }
        await this.audit.record(tx, {
          actorAdminId: adminId,
          leagueId: locked.leagueId,
          action: 'ROSTER_PLAYER_TRANSFERRED',
          resourceType: 'LEAGUE_PLAYER_OWNERSHIP',
          resourceId: locked.id,
          reason: input.reason,
          metadata: {
            seasonId: input.seasonId,
            sourceLeagueTeamId: locked.leagueTeamId,
            targetLeagueTeamId: input.targetLeagueTeamId,
            amountMinor: input.amountMinor
          }
        });
        const sourceRoster = await this.rosterAggregate(tx, locked.leagueTeamId);
        await this.setRosterStatus(
          tx,
          locked.leagueTeamId,
          sourceRoster.salaryMinor,
          sourceSalaryCapMinor
        );
        await this.setRosterStatus(
          tx,
          input.targetLeagueTeamId,
          projectedSalaryMinor,
          targetSalaryCapMinor
        );
        return {
          ...this.result(ownership, transaction, {
            rosterCount: targetRoster.rosterCount + 1,
            salaryMinor: projectedSalaryMinor,
            salaryCapMinor: targetSalaryCapMinor
          }),
          sourceSummary: { ...sourceRoster, salaryCapMinor: sourceSalaryCapMinor }
        };
  }

  async upgradeCard(raw: UpgradePlayerCardRequest, adminId: string, at = new Date()) {
    const input = UpgradePlayerCardRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'OWNERSHIP', id: input.ownershipId });
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    const current = await this.loadOwnership(input.ownershipId, input.seasonId);
    await this.authorization.requireLeagueManager(adminId, current.leagueId);

    return this.receipts.execute(adminId, 'ROSTER_PLAYER_CARD_UPGRADE', input.idempotencyKey,
      async (tx) => {
        await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
        await this.locks.lockTeam(tx, current.leagueTeamId);
        await this.locks.lockOwnership(tx, current.leagueId, current.footballPlayerId);
        await this.transferWindows.requireAllowedWithClient(tx, input.seasonId, 'CARD_UPGRADE', at);
        const locked = await tx.leaguePlayerOwnership.findUniqueOrThrow({
          where: { id: input.ownershipId }
        });
        this.assertMutableOwnership(locked, input.expectedVersion);
        if (locked.leagueTeamId !== current.leagueTeamId) {
          throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry team has changed', 409);
        }
        const build = await this.loadBuild(tx, input.newPlayerCardId);
        if (build.playerCard.playerId !== locked.footballPlayerId) {
          throw new LeagueRosterError(
            'PLAYER_CARD_IDENTITY_MISMATCH',
            'New card belongs to a different football player',
            409
          );
        }
        const quote = await this.salaryRules.quoteWithClient(
          tx,
          locked.leagueId,
          build.maxOverall,
          at,
          locked.birdBaselineOverall ?? locked.maxOverallSnapshot
        );
        const roster = await this.rosterAggregate(tx, locked.leagueTeamId);
        const projectedSalaryMinor = roster.salaryMinor - locked.salaryMinor + quote.salaryMinor;
        const configuredCap = await this.teamSalaryCaps.readWithClient(tx, locked.leagueTeamId);
        if (configuredCap === null && quote.salaryMinor >= locked.salaryMinor) {
          await this.teamSalaryCaps.requireWithClient(tx, locked.leagueTeamId);
        }
        const salaryCapMinor = configuredCap ?? 0;
        if (projectedSalaryMinor > salaryCapMinor
          && quote.salaryMinor >= locked.salaryMinor) {
          throw this.salaryCapExceeded(
            roster.salaryMinor,
            quote.salaryMinor - locked.salaryMinor,
            projectedSalaryMinor,
            salaryCapMinor
          );
        }
        const ownership = await tx.leaguePlayerOwnership.update({
          where: { id: locked.id },
          data: {
            currentPlayerCardId: input.newPlayerCardId,
            maxOverallSnapshot: build.maxOverall,
            birdBaselineOverall: locked.birdBaselineOverall ?? locked.maxOverallSnapshot,
            birdDiscountApplied: quote.birdDiscountApplied,
            salaryRuleVersionId: quote.salaryRuleVersionId,
            salaryMinor: quote.salaryMinor,
            version: { increment: 1 }
          }
        });
        const transaction = await tx.rosterTransaction.create({
          data: {
            leagueId: locked.leagueId,
            seasonId: input.seasonId,
            type: 'CARD_UPGRADE',
            footballPlayerId: locked.footballPlayerId,
            sourceLeagueTeamId: locked.leagueTeamId,
            targetLeagueTeamId: locked.leagueTeamId,
            oldPlayerCardId: locked.currentPlayerCardId,
            newPlayerCardId: input.newPlayerCardId,
            oldSalaryMinor: locked.salaryMinor,
            newSalaryMinor: quote.salaryMinor,
            amountMinor: input.amountMinor,
            reason: input.reason,
            createdByAdminId: adminId,
            createdAt: at
          }
        });
        if (input.amountMinor !== null) {
          await tx.financeLedgerEntry.create({
            data: {
              leagueId: locked.leagueId,
              leagueTeamId: locked.leagueTeamId,
              seasonId: input.seasonId,
              rosterTransactionId: transaction.id,
              direction: 'DEBIT',
              type: 'CARD_UPGRADE',
              amountMinor: input.amountMinor,
              note: input.reason,
              createdAt: at
            }
          });
        }
        await this.audit.record(tx, {
          actorAdminId: adminId,
          leagueId: locked.leagueId,
          action: 'ROSTER_PLAYER_CARD_UPGRADED',
          resourceType: 'LEAGUE_PLAYER_OWNERSHIP',
          resourceId: locked.id,
          reason: input.reason,
          metadata: {
            oldPlayerCardId: locked.currentPlayerCardId,
            newPlayerCardId: input.newPlayerCardId,
            oldSalaryMinor: locked.salaryMinor,
            newSalaryMinor: quote.salaryMinor
          }
        });
        await this.setRosterStatus(
          tx,
          locked.leagueTeamId,
          projectedSalaryMinor,
          salaryCapMinor
        );
        return this.result(ownership, transaction, {
          rosterCount: roster.rosterCount,
          salaryMinor: projectedSalaryMinor,
          salaryCapMinor
        });
      }, input);
  }

  async emergencyCorrect(raw: EmergencyCorrectRosterRequest, adminId: string, at = new Date()) {
    const input = EmergencyCorrectRosterRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'OWNERSHIP', id: input.ownershipId });
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    if (input.targetLeagueTeamId) {
      await this.visibility.requireVisible({ type: 'TEAM', id: input.targetLeagueTeamId });
    }
    const current = await this.loadOwnership(input.ownershipId, input.seasonId);
    await this.authorization.requirePlatformAdmin(adminId);
    const targetTeamId = input.targetLeagueTeamId ?? current.leagueTeamId;
    if (targetTeamId !== current.leagueTeamId) {
      await this.loadScope(input.seasonId, targetTeamId);
    }

    return this.receipts.execute(adminId, 'ROSTER_EMERGENCY_CORRECTION', input.idempotencyKey,
      async (tx) => {
        await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
        await this.locks.lockTeams(tx, [current.leagueTeamId, targetTeamId]);
        await this.locks.lockOwnership(tx, current.leagueId, current.footballPlayerId);
        if (targetTeamId !== current.leagueTeamId) {
          await this.loadScopeWithClient(tx, input.seasonId, targetTeamId);
        }
        const locked = await tx.leaguePlayerOwnership.findUniqueOrThrow({
          where: { id: input.ownershipId }
        });
        this.assertMutableOwnership(locked, input.expectedVersion);
        if (locked.leagueTeamId !== current.leagueTeamId) {
          throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry team has changed', 409);
        }
        const newCardId = input.newPlayerCardId ?? locked.currentPlayerCardId;
        const build = await this.loadBuild(tx, newCardId);
        if (build.playerCard.playerId !== locked.footballPlayerId) {
          throw new LeagueRosterError(
            'PLAYER_CARD_IDENTITY_MISMATCH',
            'Correction card belongs to a different football player',
            409
          );
        }
        const quote = await this.salaryRules.quoteWithClient(
          tx,
          locked.leagueId,
          build.maxOverall,
          at,
          targetTeamId === locked.leagueTeamId ? (locked.birdBaselineOverall ?? locked.maxOverallSnapshot) : undefined
        );
        const targetRoster = await this.rosterAggregate(tx, targetTeamId);
        const movingTeams = targetTeamId !== locked.leagueTeamId;
        if (movingTeams && targetRoster.rosterCount >= MAX_ROSTER_SIZE) {
          throw new LeagueRosterError('TEAM_ROSTER_FULL', 'Target team roster is full', 409);
        }
        const projectedSalaryMinor = targetRoster.salaryMinor
          - (movingTeams ? 0 : locked.salaryMinor)
          + quote.salaryMinor;
        const configuredTargetCap = await this.teamSalaryCaps.readWithClient(tx, targetTeamId);
        if (configuredTargetCap === null && quote.salaryMinor > (movingTeams ? 0 : locked.salaryMinor)) {
          await this.teamSalaryCaps.requireWithClient(tx, targetTeamId);
        }
        const targetSalaryCapMinor = configuredTargetCap ?? 0;
        if (quote.salaryMinor > (movingTeams ? 0 : locked.salaryMinor)
          && projectedSalaryMinor > targetSalaryCapMinor) {
          throw this.salaryCapExceeded(
            targetRoster.salaryMinor,
            quote.salaryMinor,
            projectedSalaryMinor,
            targetSalaryCapMinor
          );
        }
        const ownership = await tx.leaguePlayerOwnership.update({
          where: { id: locked.id },
          data: {
            leagueTeamId: targetTeamId,
            currentPlayerCardId: newCardId,
            maxOverallSnapshot: build.maxOverall,
            birdBaselineOverall: movingTeams ? build.maxOverall : (locked.birdBaselineOverall ?? locked.maxOverallSnapshot),
            birdDiscountApplied: movingTeams ? false : quote.birdDiscountApplied,
            salaryRuleVersionId: quote.salaryRuleVersionId,
            salaryMinor: quote.salaryMinor,
            version: { increment: 1 }
          }
        });
        const transaction = await tx.rosterTransaction.create({
          data: {
            leagueId: locked.leagueId,
            seasonId: input.seasonId,
            type: 'EMERGENCY_CORRECTION',
            footballPlayerId: locked.footballPlayerId,
            sourceLeagueTeamId: locked.leagueTeamId,
            targetLeagueTeamId: targetTeamId,
            oldPlayerCardId: locked.currentPlayerCardId,
            newPlayerCardId: newCardId,
            oldSalaryMinor: locked.salaryMinor,
            newSalaryMinor: quote.salaryMinor,
            reason: input.reason,
            createdByAdminId: adminId,
            createdAt: at
          }
        });
        await this.audit.record(tx, {
          actorAdminId: adminId,
          leagueId: locked.leagueId,
          action: 'ROSTER_EMERGENCY_CORRECTED',
          resourceType: 'LEAGUE_PLAYER_OWNERSHIP',
          resourceId: locked.id,
          reason: input.reason,
          metadata: { targetTeamId, newCardId }
        });
        if (movingTeams) {
          const sourceRoster = await this.rosterAggregate(tx, locked.leagueTeamId);
          const sourceSalaryCapMinor = await this.teamSalaryCaps.readWithClient(tx, locked.leagueTeamId) ?? 0;
          await this.setRosterStatus(
            tx,
            locked.leagueTeamId,
            sourceRoster.salaryMinor,
            sourceSalaryCapMinor
          );
        }
        await this.setRosterStatus(
          tx,
          targetTeamId,
          projectedSalaryMinor,
          targetSalaryCapMinor
        );
        return this.result(ownership, transaction, {
          rosterCount: targetRoster.rosterCount + (movingTeams ? 1 : 0),
          salaryMinor: projectedSalaryMinor,
          salaryCapMinor: targetSalaryCapMinor
        });
      }, input);
  }

  async updateLifecycleStatus(raw: UpdateRosterLifecycleRequest, adminId: string) {
    const input = UpdateRosterLifecycleRequestSchema.parse(raw);
    await this.visibility.requireVisible({ type: 'OWNERSHIP', id: input.ownershipId });
    await this.visibility.requireVisible({ type: 'SEASON', id: input.seasonId });
    const current = await this.loadOwnership(input.ownershipId, input.seasonId);
    await this.authorization.requireLeagueManager(adminId, current.leagueId);

    return this.receipts.execute(adminId, 'ROSTER_PLAYER_LIFECYCLE_UPDATE', input.idempotencyKey,
      (tx) => this.updateLifecycleStatusWithClient(tx, input, adminId), input);
  }

  async updateLifecycleStatusWithClient(
    tx: Prisma.TransactionClient,
    input: Pick<UpdateRosterLifecycleRequest, 'seasonId' | 'ownershipId' | 'status' | 'reason' | 'expectedVersion'>,
    adminId: string
  ) {
    const season = await tx.leagueSeason.findUnique({ where: { id: input.seasonId }, select: { leagueId: true } });
    if (!season) throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Season and roster entry differ', 409);
    const current = await tx.leaguePlayerOwnership.findUnique({ where: { id: input.ownershipId } });
    if (!current || current.leagueId !== season.leagueId) throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Season and roster entry differ', 409);
    await this.valuationSnapshots.synchronizeSeasonBeforeRosterMutation(tx, input.seasonId);
    await this.locks.lockOwnership(tx, current.leagueId, current.footballPlayerId);
    const locked = await tx.leaguePlayerOwnership.findUniqueOrThrow({ where: { id: input.ownershipId } });
    if (locked.version !== input.expectedVersion) {
      throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry has changed', 409, { currentVersion: locked.version });
    }
    if (!['ACTIVE', 'DISAPPEARED', 'RETIRED'].includes(locked.status)) {
      throw new LeagueRosterError('ROSTER_LIFECYCLE_CHANGE_NOT_ALLOWED', 'Released or transferred entries cannot be restored directly', 409);
    }
    const returningFromDisappearance = input.status === 'ACTIVE' && locked.status === 'DISAPPEARED';
    const returnQuote = returningFromDisappearance
      ? await this.salaryRules.quoteWithClient(tx, locked.leagueId, locked.maxOverallSnapshot)
      : null;
    const ownership = await tx.leaguePlayerOwnership.update({
      where: { id: locked.id }, data: {
        status: input.status,
        ...(returnQuote
          ? { birdBaselineOverall: locked.maxOverallSnapshot, birdDiscountApplied: false,
              salaryMinor: returnQuote.salaryMinor, salaryRuleVersionId: returnQuote.salaryRuleVersionId }
          : input.status !== 'ACTIVE' ? { birdDiscountApplied: false } : {}),
        version: { increment: 1 }
      }
    });
    await this.audit.record(tx, {
      actorAdminId: adminId, leagueId: locked.leagueId, action: 'ROSTER_PLAYER_LIFECYCLE_UPDATED',
      resourceType: 'LEAGUE_PLAYER_OWNERSHIP', resourceId: locked.id, reason: input.reason,
      metadata: { previousStatus: locked.status, status: input.status }
    });
    return this.ownershipResult(ownership);
  }

  private async loadScope(seasonId: string, leagueTeamId: string) {
    return this.loadScopeWithClient(this.prisma, seasonId, leagueTeamId);
  }

  private async authorizeManualFee(adminId: string, fee: number | undefined) {
    if (fee !== undefined) await this.authorization.requirePlatformAdmin(adminId);
  }

  private async feeQuote(
    client: Prisma.TransactionClient,
    leagueId: string,
    playerId: string,
    manualFeeMinor: number | undefined,
    at: Date
  ): Promise<AppliedTransactionFee | null> {
    if (manualFeeMinor !== undefined) {
      return {
        valuationSnapshotMinor: null,
        transactionFeeMinor: manualFeeMinor,
        transactionFeeRuleVersionId: null
      };
    }
    return this.transactionFees.quoteIfConfiguredWithClient(client, leagueId, playerId, at);
  }

  private async writeFeeLedger(
    client: Prisma.TransactionClient,
    leagueTeamId: string,
    seasonId: string,
    rosterTransactionId: string,
    fee: { transactionFeeMinor: number } | null,
    reason: string,
    at: Date
  ) {
    if (!fee || fee.transactionFeeMinor === 0) return;
    await client.financeLedgerEntry.create({
      data: {
        leagueId: (await client.leagueTeam.findUniqueOrThrow({ where: { id: leagueTeamId }, select: { leagueId: true } })).leagueId,
        leagueTeamId,
        seasonId,
        rosterTransactionId,
        direction: 'DEBIT',
        type: 'TRANSACTION_FEE',
        amountMinor: fee.transactionFeeMinor,
        note: `交易手续费：${reason}`,
        createdAt: at
      }
    });
  }

  private async loadOwnership(ownershipId: string, seasonId: string) {
    const [ownership, season] = await Promise.all([
      this.prisma.leaguePlayerOwnership.findUnique({ where: { id: ownershipId } }),
      this.prisma.leagueSeason.findUnique({ where: { id: seasonId } })
    ]);
    if (!ownership) {
      throw new LeagueRosterError('ROSTER_ENTRY_NOT_FOUND', 'Roster entry was not found', 404);
    }
    if (!season || season.leagueId !== ownership.leagueId) {
      throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Season and roster entry differ', 409);
    }
    return ownership;
  }

  private async loadBuild(client: Prisma.TransactionClient, playerCardId: string) {
    const build = await this.playerBuilds.resolveOrDeriveWithClient(client, playerCardId);
    if (!build) {
      throw new LeagueRosterError(
        'PLAYER_AUTO_BUILD_MISSING',
        'The selected player card has no automatic build',
        422
      );
    }
    return build;
  }

  private async rosterAggregate(client: Prisma.TransactionClient, leagueTeamId: string) {
    const aggregate = await client.leaguePlayerOwnership.aggregate({
      where: { leagueTeamId, status: 'ACTIVE' },
      _count: { _all: true },
      _sum: { salaryMinor: true }
    });
    return {
      rosterCount: aggregate._count._all,
      salaryMinor: aggregate._sum.salaryMinor ?? 0
    };
  }

  private assertMutableOwnership(
    ownership: { status: string; version: number },
    expectedVersion: number
  ) {
    if (ownership.status !== 'ACTIVE') {
      throw new LeagueRosterError('ROSTER_ENTRY_NOT_ACTIVE', 'Roster entry is not active', 409);
    }
    if (ownership.version !== expectedVersion) {
      throw new LeagueRosterError('VERSION_CONFLICT', 'Roster entry has changed', 409, {
        currentVersion: ownership.version
      });
    }
  }

  private async setRosterStatus(
    client: Prisma.TransactionClient,
    leagueTeamId: string,
    salaryMinor: number,
    salaryCapMinor: number
  ) {
    const rosterStatus = salaryMinor > salaryCapMinor ? 'OVER_CAP' : 'COMPLIANT';
    await client.leagueTeam.updateMany({
      where: { id: leagueTeamId, rosterStatus: { not: rosterStatus } },
      data: { rosterStatus, version: { increment: 1 } }
    });
  }

  private salaryCapExceeded(
    currentSalaryMinor: number,
    playerSalaryMinor: number,
    projectedSalaryMinor: number,
    salaryCapMinor: number
  ) {
    return new LeagueRosterError(
      'TEAM_SALARY_CAP_EXCEEDED',
      'The operation would exceed the team salary cap',
      409,
      { currentSalaryMinor, playerSalaryMinor, projectedSalaryMinor, salaryCapMinor }
    );
  }

  private async loadScopeWithClient(
    client: PrismaService | Prisma.TransactionClient,
    seasonId: string,
    leagueTeamId: string
  ) {
    const [season, team] = await Promise.all([
      client.leagueSeason.findUnique({ where: { id: seasonId } }),
      client.leagueTeam.findUnique({ where: { id: leagueTeamId } })
    ]);
    if (!season || !team) {
      throw new LeagueRosterError('ROSTER_SCOPE_NOT_FOUND', 'Season or league team was not found', 404);
    }
    if (season.leagueId !== team.leagueId) {
      throw new LeagueRosterError('ROSTER_SCOPE_MISMATCH', 'Season and league team differ', 409);
    }
    if (team.status === 'ARCHIVED') {
      throw new LeagueRosterError('TEAM_ARCHIVED', 'League team has withdrawn', 409);
    }
    if (team.status !== 'ACTIVE' || team.teamNumber === null) {
      throw new LeagueRosterError(
        'LEAGUE_TEAM_NOT_ELIGIBLE',
        'Only active, numbered league teams may change their roster',
        409,
        { teamStatus: team.status, teamNumber: team.teamNumber }
      );
    }
    return { leagueId: team.leagueId };
  }

  private playerAlreadyOwned(leagueTeamId?: string) {
    return new LeagueRosterError(
      'LEAGUE_PLAYER_ALREADY_OWNED',
      'This football player already belongs to a team in the league',
      409,
      leagueTeamId ? { leagueTeamId } : {}
    );
  }

  private result(
    ownership: {
      id: string;
      leagueId: string;
      leagueTeamId: string;
      footballPlayerId: string;
      currentPlayerCardId: string;
      maxOverallSnapshot: number;
      salaryRuleVersionId: string;
      salaryMinor: number;
      acquiredAt: Date;
      status: RosterMutationOwnership['status'];
      version: number;
    },
    transaction: {
      id: string;
      leagueId: string;
      seasonId: string;
      type: 'BUY' | 'SELL' | 'RELEASE' | 'TRANSFER' | 'CARD_UPGRADE'
        | 'FORCED_TRANSFER' | 'SALARY_RECALCULATION' | 'EMERGENCY_CORRECTION';
      footballPlayerId: string;
      sourceLeagueTeamId: string | null;
      targetLeagueTeamId: string | null;
      oldPlayerCardId: string | null;
      newPlayerCardId: string | null;
      oldSalaryMinor: number | null;
      newSalaryMinor: number | null;
      amountMinor: number | null;
      valuationSnapshotMinor: number | null;
      transactionFeeMinor: number | null;
      transactionFeeRuleVersionId: string | null;
      reason: string;
      createdByAdminId: string | null;
      createdByUserId: string | null;
      createdAt: Date;
    },
    summary: { rosterCount: number; salaryMinor: number; salaryCapMinor: number }
  ): RosterMutationResponse {
    return {
      ownership: this.ownershipResult(ownership),
      transaction: {
        id: transaction.id,
        leagueId: transaction.leagueId,
        seasonId: transaction.seasonId,
        type: transaction.type,
        playerId: transaction.footballPlayerId,
        sourceLeagueTeamId: transaction.sourceLeagueTeamId,
        targetLeagueTeamId: transaction.targetLeagueTeamId,
        oldPlayerCardId: transaction.oldPlayerCardId,
        newPlayerCardId: transaction.newPlayerCardId,
        oldSalaryMinor: transaction.oldSalaryMinor,
        newSalaryMinor: transaction.newSalaryMinor,
        amountMinor: transaction.amountMinor,
        valuationSnapshotMinor: transaction.valuationSnapshotMinor,
        transactionFeeMinor: transaction.transactionFeeMinor,
        transactionFeeRuleVersionId: transaction.transactionFeeRuleVersionId,
        reason: transaction.reason,
        createdByAdminId: transaction.createdByAdminId,
        createdByUserId: transaction.createdByUserId,
        createdAt: transaction.createdAt.toISOString()
      },
      summary
    };
  }

  private ownershipResult(ownership: {
    id: string;
    leagueId: string;
    leagueTeamId: string;
    footballPlayerId: string;
    currentPlayerCardId: string;
    maxOverallSnapshot: number;
    salaryRuleVersionId: string;
    salaryMinor: number;
    acquiredAt: Date;
    status: RosterMutationOwnership['status'];
    version: number;
  }): RosterMutationOwnership {
    return {
      id: ownership.id,
      leagueId: ownership.leagueId,
      leagueTeamId: ownership.leagueTeamId,
      playerId: ownership.footballPlayerId,
      currentPlayerCardId: ownership.currentPlayerCardId,
      maxOverall: ownership.maxOverallSnapshot,
      salaryRuleVersionId: ownership.salaryRuleVersionId,
      salaryMinor: ownership.salaryMinor,
      acquiredAt: ownership.acquiredAt.toISOString(),
      status: ownership.status,
      version: ownership.version
    };
  }
}
