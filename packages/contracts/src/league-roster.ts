import { z } from 'zod';
import { ResourceIdSchema } from './common.js';
import { ExpectedVersionSchema, IdempotencyKeySchema } from './competition.js';
import { CurrentSeasonSummarySchema, LeagueEditionSchema } from './league.js';
import { LeagueTeamDetailSchema, LeagueTeamSummarySchema } from './league-team.js';
import { PlayerCardTypeSchema, PlayerPositionSchema } from './player-catalog.js';

const TimestampSchema = z.iso.datetime();
const MAX_UNSIGNED_INT = 4_294_967_295;
const NonNegativeMoneyMinorSchema = z.number().int().nonnegative().max(MAX_UNSIGNED_INT);
const NullablePositiveMoneyMinorSchema = z.number().int().positive().max(MAX_UNSIGNED_INT).nullable();

export const MoneyMinorSchema = z.number().int().positive().max(MAX_UNSIGNED_INT);
export const DtRatingSchema = z.number().int().min(0).max(120);
export const OverallRatingSchema = z.number().int().min(0).max(120);
export const SalaryRuleStatusSchema = z.enum(['DRAFT', 'ACTIVE', 'RETIRED']);

export const SalaryTierSchema = z.object({
  minOverall: OverallRatingSchema,
  maxOverall: OverallRatingSchema,
  salaryMinor: MoneyMinorSchema
}).superRefine((tier, context) => {
  if (tier.minOverall > tier.maxOverall) {
    context.addIssue({
      code: 'custom',
      path: ['maxOverall'],
      message: 'maxOverall must be at or above minOverall'
    });
  }
});

export const SalaryTierListSchema = z.array(SalaryTierSchema).min(1).superRefine((tiers, context) => {
  let expectedMinimum = 0;

  for (const [index, tier] of tiers.entries()) {
    if (tier.minOverall !== expectedMinimum) {
      context.addIssue({
        code: 'custom',
        path: [index, 'minOverall'],
        message: `minOverall must be ${expectedMinimum} to avoid gaps or overlaps`
      });
    }
    expectedMinimum = tier.maxOverall + 1;
  }

  if (expectedMinimum !== 121) {
    context.addIssue({
      code: 'custom',
      path: [tiers.length - 1, 'maxOverall'],
      message: 'salary tiers must cover overall ratings through 120'
    });
  }
});

export const SalaryRuleVersionSchema = z.object({
  id: ResourceIdSchema,
  leagueId: ResourceIdSchema,
  version: z.number().int().positive(),
  salaryCapMinor: NonNegativeMoneyMinorSchema,
  tiers: SalaryTierListSchema,
  status: SalaryRuleStatusSchema,
  effectiveAt: TimestampSchema,
  createdByAdminId: ResourceIdSchema,
  createdAt: TimestampSchema
});
export const SalaryRuleVersionListResponseSchema = z.object({
  items: z.array(SalaryRuleVersionSchema)
});

const CreateSalaryRuleVersionFieldsSchema = z.object({
  salaryCapMinor: NonNegativeMoneyMinorSchema,
  tiers: SalaryTierListSchema,
  effectiveAt: TimestampSchema,
  expectedCurrentVersion: z.number().int().nonnegative()
});
export const CreateSalaryRuleVersionRequestSchema = CreateSalaryRuleVersionFieldsSchema.superRefine((input, context) => {
  if (Date.parse(input.effectiveAt) > Date.now()) {
    context.addIssue({
      code: 'custom',
      path: ['effectiveAt'],
      message: 'future salary rule activation is not supported yet'
    });
  }
});
export const PreviewSalaryRuleRequestSchema = CreateSalaryRuleVersionFieldsSchema.pick({
  salaryCapMinor: true,
  tiers: true
});
export const SalaryRulePreviewResponseSchema = z.object({
  salaryCapMinor: NonNegativeMoneyMinorSchema,
  teams: z.array(z.object({
    leagueTeamId: ResourceIdSchema,
    teamName: z.string().min(1),
    currentSalaryMinor: NonNegativeMoneyMinorSchema,
    projectedSalaryMinor: NonNegativeMoneyMinorSchema,
    deltaMinor: z.number().int(),
    projectedStatus: z.enum(['COMPLIANT', 'OVER_CAP'])
  }))
});

export const TransferOperationSchema = z.enum(['BUY', 'SELL', 'TRANSFER', 'CARD_UPGRADE']);

const TransferWindowFieldsSchema = z.object({
  name: z.string().trim().min(1).max(64),
  startsAt: TimestampSchema,
  endsAt: TimestampSchema,
  allowBuy: z.boolean(),
  allowSell: z.boolean(),
  allowTransfer: z.boolean(),
  allowCardUpgrade: z.boolean()
}).superRefine((window, context) => {
  if (Date.parse(window.startsAt) >= Date.parse(window.endsAt)) {
    context.addIssue({
      code: 'custom',
      path: ['endsAt'],
      message: 'endsAt must be after startsAt'
    });
  }
  if (!window.allowBuy && !window.allowSell && !window.allowTransfer && !window.allowCardUpgrade) {
    context.addIssue({
      code: 'custom',
      path: ['allowBuy'],
      message: 'at least one transfer operation must be enabled'
    });
  }
});

export const CreateTransferWindowRequestSchema = TransferWindowFieldsSchema;
export const UpdateTransferWindowRequestSchema = TransferWindowFieldsSchema.and(z.object({
  expectedVersion: ExpectedVersionSchema
}));
export const TransferWindowSchema = TransferWindowFieldsSchema.and(z.object({
  id: ResourceIdSchema,
  seasonId: ResourceIdSchema,
  createdByAdminId: ResourceIdSchema,
  version: z.number().int().positive(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema
}));
export const TransferWindowListResponseSchema = z.object({ items: z.array(TransferWindowSchema) });

export const RosterEntryStatusSchema = z.enum([
  'ACTIVE',
  'RELEASED',
  'TRANSFERRED',
  'DISAPPEARED',
  'RETIRED'
]);
export const RosterEntrySchema = z.object({
  id: ResourceIdSchema,
  leagueId: ResourceIdSchema,
  leagueTeamId: ResourceIdSchema,
  playerId: ResourceIdSchema,
  playerName: z.string().min(1),
  currentPlayerCardId: ResourceIdSchema,
  cardName: z.string().min(1),
  maxOverall: OverallRatingSchema.min(1),
  salaryRuleVersionId: ResourceIdSchema,
  salaryMinor: MoneyMinorSchema,
  acquiredAt: TimestampSchema,
  acquisitionType: z.enum(['NORMAL', 'FORCED_TRANSFER']).optional(),
  acquisitionSeasonId: ResourceIdSchema.nullable().optional(),
  forcedTransferBadge: z.boolean().optional(),
  status: RosterEntryStatusSchema,
  version: z.number().int().positive()
});

export const RosterTransactionTypeSchema = z.enum([
  'BUY',
  'SELL',
  'RELEASE',
  'TRANSFER',
  'FORCED_TRANSFER',
  'CARD_UPGRADE',
  'SALARY_RECALCULATION',
  'EMERGENCY_CORRECTION'
]);
export const RosterTransactionSchema = z.object({
  id: ResourceIdSchema,
  leagueId: ResourceIdSchema,
  seasonId: ResourceIdSchema,
  type: RosterTransactionTypeSchema,
  playerId: ResourceIdSchema,
  sourceLeagueTeamId: ResourceIdSchema.nullable(),
  targetLeagueTeamId: ResourceIdSchema.nullable(),
  oldPlayerCardId: ResourceIdSchema.nullable(),
  newPlayerCardId: ResourceIdSchema.nullable(),
  oldSalaryMinor: NonNegativeMoneyMinorSchema.nullable(),
  newSalaryMinor: NonNegativeMoneyMinorSchema.nullable(),
  amountMinor: NullablePositiveMoneyMinorSchema,
  valuationSnapshotMinor: NonNegativeMoneyMinorSchema.nullable().default(null),
  transactionFeeMinor: NonNegativeMoneyMinorSchema.nullable().default(null),
  transactionFeeRuleVersionId: ResourceIdSchema.nullable().default(null),
  reason: z.string().min(1).max(512),
  createdByAdminId: ResourceIdSchema.nullable(),
  createdByUserId: ResourceIdSchema.nullable().default(null),
  createdAt: TimestampSchema
});

export const RosterMutationOwnershipSchema = z.object({
  id: ResourceIdSchema,
  leagueId: ResourceIdSchema,
  leagueTeamId: ResourceIdSchema,
  playerId: ResourceIdSchema,
  currentPlayerCardId: ResourceIdSchema,
  maxOverall: OverallRatingSchema.min(1),
  salaryRuleVersionId: ResourceIdSchema,
  salaryMinor: MoneyMinorSchema,
  acquiredAt: TimestampSchema,
  acquisitionType: z.enum(['NORMAL', 'FORCED_TRANSFER']).optional(),
  acquisitionSeasonId: ResourceIdSchema.nullable().optional(),
  forcedTransferBadge: z.boolean().optional(),
  status: RosterEntryStatusSchema,
  version: z.number().int().positive()
});

export const RosterMutationSummarySchema = z.object({
  rosterCount: z.number().int().nonnegative().max(25),
  salaryMinor: NonNegativeMoneyMinorSchema,
  salaryCapMinor: MoneyMinorSchema
});

export const RosterMutationResponseSchema = z.object({
  ownership: RosterMutationOwnershipSchema,
  transaction: RosterTransactionSchema,
  summary: RosterMutationSummarySchema,
  sourceSummary: RosterMutationSummarySchema.optional()
});

export const SalaryRecalculationResponseSchema = z.object({
  leagueId: ResourceIdSchema,
  seasonId: ResourceIdSchema,
  salaryRuleVersionId: ResourceIdSchema,
  recalculatedPlayers: z.number().int().nonnegative(),
  overCapTeams: z.number().int().nonnegative(),
  teams: z.array(z.object({
    leagueTeamId: ResourceIdSchema,
    salaryMinor: NonNegativeMoneyMinorSchema,
    rosterStatus: z.enum(['COMPLIANT', 'OVER_CAP'])
  }))
});

export const SalaryRefreshPreviewResponseSchema = z.object({
  leagueId: ResourceIdSchema,
  seasonId: ResourceIdSchema,
  salaryRuleVersionId: ResourceIdSchema,
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  players: z.array(z.object({
    ownershipId: ResourceIdSchema,
    leagueTeamId: ResourceIdSchema,
    playerName: z.string(),
    oldOverall: OverallRatingSchema,
    newOverall: OverallRatingSchema,
    oldSalaryMinor: NonNegativeMoneyMinorSchema,
    newSalaryMinor: NonNegativeMoneyMinorSchema,
    birdDiscountApplied: z.boolean()
  })),
  teams: z.array(z.object({
    leagueTeamId: ResourceIdSchema,
    teamName: z.string(),
    currentSalaryMinor: NonNegativeMoneyMinorSchema,
    projectedSalaryMinor: NonNegativeMoneyMinorSchema,
    salaryCapMinor: NonNegativeMoneyMinorSchema.nullable(),
    projectedOverCap: z.boolean()
  }))
});

export const FinanceLedgerDirectionSchema = z.enum(['DEBIT', 'CREDIT']);
export const FinanceSettlementCategorySchema = z.enum([
  'TRANSACTION_AMOUNT',
  'LUXURY_TAX',
  'OFFSEASON_FEE',
  'UNFINISHED_MATCH_PENALTY',
  'PLAYER_AUCTION',
  'TEAM_AUCTION',
  'ROOKIE_SELECTION',
  'INSTALLMENT_PAYMENT',
  'OTHER_ADJUSTMENT'
]);
export const FinanceLedgerTypeSchema = z.enum([
  'PLAYER_PURCHASE',
  'PLAYER_SALE',
  'PLAYER_TRANSFER',
  'CARD_UPGRADE',
  'TRANSACTION_FEE',
  'LUXURY_TAX',
  'OFFSEASON_FEE',
  'UNFINISHED_MATCH_PENALTY',
  'AUCTION',
  'ROOKIE_SELECTION',
  'INSTALLMENT_PAYMENT',
  'MANUAL_ADJUSTMENT'
]);
export const FinanceLedgerEntrySchema = z.object({
  id: ResourceIdSchema,
  leagueId: ResourceIdSchema,
  leagueTeamId: ResourceIdSchema,
  seasonId: ResourceIdSchema.nullable().default(null),
  rosterTransactionId: ResourceIdSchema.nullable(),
  direction: FinanceLedgerDirectionSchema,
  type: FinanceLedgerTypeSchema,
  settlementCategory: FinanceSettlementCategorySchema.nullable().default(null),
  amountMinor: MoneyMinorSchema,
  note: z.string().max(512),
  createdAt: TimestampSchema
});
export const FinanceLedgerListItemSchema = FinanceLedgerEntrySchema.extend({
  teamName: z.string().min(1),
  teamNumber: z.number().int().nonnegative().nullable().optional()
});
export const FinanceLedgerListResponseSchema = z.object({
  items: z.array(FinanceLedgerListItemSchema),
  nextCursor: z.string().nullable()
});

export const RosterOperationAvailabilitySchema = z.object({
  BUY: z.boolean(),
  SELL: z.boolean(),
  TRANSFER: z.boolean(),
  CARD_UPGRADE: z.boolean()
});
export const TeamRosterSummarySchema = z.object({
  rosterCount: z.number().int().nonnegative().max(25),
  salaryMinor: NonNegativeMoneyMinorSchema,
  salaryCapMinor: NonNegativeMoneyMinorSchema
});
export const TeamRosterViewSchema = z.object({
  teamId: ResourceIdSchema,
  teamName: z.string().min(1),
  seasonId: ResourceIdSchema,
  entries: z.array(RosterEntrySchema),
  summary: TeamRosterSummarySchema,
  operations: RosterOperationAvailabilitySchema,
  activeWindowName: z.string().nullable()
});

export const RosterCandidateCardSchema = z.object({
  id: ResourceIdSchema,
  cardName: z.string().min(1),
  imageUrl: z.string().nullable(),
  position: z.string().min(1),
  overallRating: z.number().int().positive(),
  maxOverall: OverallRatingSchema.min(1).nullable(),
  salaryMinor: NonNegativeMoneyMinorSchema.nullable(),
  upgradeSalaryMinor: NonNegativeMoneyMinorSchema.nullable().optional(),
  recommended: z.boolean()
});
export const RosterPlayerCandidateSchema = z.object({
  playerId: ResourceIdSchema,
  playerName: z.string().min(1),
  ownedByTeamId: ResourceIdSchema.nullable(),
  recommendedPlayerCardId: ResourceIdSchema.nullable(),
  cards: z.array(RosterCandidateCardSchema)
});
export const RosterPlayerCandidateListResponseSchema = z.object({
  items: z.array(RosterPlayerCandidateSchema)
});
export const RosterPlayerCandidateQuerySchema = z.object({
  keyword: z.string().trim().min(1).max(80),
  position: PlayerPositionSchema.optional(),
  cardType: PlayerCardTypeSchema.optional(),
  cardPackId: ResourceIdSchema.optional()
});

export const MyLeagueTeamSummarySchema = LeagueTeamSummarySchema.extend({
  leagueName: z.string().min(1),
  leagueDescription: z.string(),
  leagueLogoUrl: z.string().nullable(),
  leagueEdition: LeagueEditionSchema,
  currentSeason: CurrentSeasonSummarySchema.nullable()
});
export const MyLeagueTeamListResponseSchema = z.object({
  items: z.array(MyLeagueTeamSummarySchema),
  nextCursor: z.string().nullable()
});
export const MyLeagueTeamRosterEntrySchema = RosterEntrySchema.extend({
  position: PlayerPositionSchema,
  heightCm: z.number().int().positive().nullable()
});
export const MyLeagueTeamOverviewSchema = z.object({
  team: LeagueTeamDetailSchema,
  leagueName: z.string().min(1),
  roster: z.array(MyLeagueTeamRosterEntrySchema),
  ledger: z.array(FinanceLedgerListItemSchema),
  canManageValuations: z.boolean(),
  currentWindow: z.object({
    name: z.string().min(1),
    endsAt: TimestampSchema,
    operations: RosterOperationAvailabilitySchema
  }).nullable()
});

const RosterMutationBaseSchema = z.object({
  seasonId: ResourceIdSchema,
  idempotencyKey: IdempotencyKeySchema,
  reason: z.string().trim().min(1).max(512)
});

export const AcquirePlayerRequestSchema = RosterMutationBaseSchema.extend({
  reason: z.string().trim().max(512).optional()
    .transform((value) => value || '购买球员（未填写原因）'),
  targetLeagueTeamId: ResourceIdSchema,
  playerCardId: ResourceIdSchema,
  amountMinor: MoneyMinorSchema
});
export const ReleasePlayerRequestSchema = RosterMutationBaseSchema.extend({
  ownershipId: ResourceIdSchema,
  amountMinor: MoneyMinorSchema.nullable().default(null),
  expectedVersion: ExpectedVersionSchema
});
export const TransferCostPreviewSchema = z.object({
  transactionFeeMinor: NonNegativeMoneyMinorSchema,
  newSalaryMinor: NonNegativeMoneyMinorSchema,
  projectedSalaryMinor: NonNegativeMoneyMinorSchema,
  salaryCapMinor: NonNegativeMoneyMinorSchema
});
export type TransferCostPreview = z.infer<typeof TransferCostPreviewSchema>;
export const TransferPlayerRequestSchema = RosterMutationBaseSchema.extend({
  expectedCost: TransferCostPreviewSchema.optional(),
  ownershipId: ResourceIdSchema,
  targetLeagueTeamId: ResourceIdSchema,
  amountMinor: MoneyMinorSchema.nullable().default(null),
  manualTransactionFeeMinor: NonNegativeMoneyMinorSchema.optional(),
  expectedVersion: ExpectedVersionSchema
});
export const UpgradePlayerCardRequestSchema = RosterMutationBaseSchema.extend({
  ownershipId: ResourceIdSchema,
  newPlayerCardId: ResourceIdSchema,
  amountMinor: MoneyMinorSchema.nullable().default(null),
  expectedVersion: ExpectedVersionSchema
});
export const RecalculateLeagueSalaryRequestSchema = RosterMutationBaseSchema.extend({
  leagueId: ResourceIdSchema,
  salaryRuleVersionId: ResourceIdSchema,
  expectedPreviewHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  confirm: z.literal(true)
});
export const EmergencyCorrectRosterRequestSchema = RosterMutationBaseSchema.extend({
  ownershipId: ResourceIdSchema,
  targetLeagueTeamId: ResourceIdSchema.nullable().default(null),
  newPlayerCardId: ResourceIdSchema.nullable().default(null),
  expectedVersion: ExpectedVersionSchema
}).superRefine((input, context) => {
  if (input.targetLeagueTeamId === null && input.newPlayerCardId === null) {
    context.addIssue({
      code: 'custom',
      path: ['targetLeagueTeamId'],
      message: 'targetLeagueTeamId or newPlayerCardId is required'
    });
  }
});
export const UpdateRosterLifecycleRequestSchema = RosterMutationBaseSchema.extend({
  ownershipId: ResourceIdSchema,
  status: z.enum(['ACTIVE', 'DISAPPEARED', 'RETIRED']),
  expectedVersion: ExpectedVersionSchema
});
export const RosterLifecycleUpdateResponseSchema = RosterMutationOwnershipSchema;

export type SalaryRuleVersion = z.infer<typeof SalaryRuleVersionSchema>;
export type SalaryRuleVersionListResponse = z.infer<typeof SalaryRuleVersionListResponseSchema>;
export type CreateSalaryRuleVersionRequest = z.infer<typeof CreateSalaryRuleVersionRequestSchema>;
export type PreviewSalaryRuleRequest = z.infer<typeof PreviewSalaryRuleRequestSchema>;
export type SalaryRulePreviewResponse = z.infer<typeof SalaryRulePreviewResponseSchema>;
export type CreateTransferWindowRequest = z.infer<typeof CreateTransferWindowRequestSchema>;
export type UpdateTransferWindowRequest = z.infer<typeof UpdateTransferWindowRequestSchema>;
export type TransferOperation = z.infer<typeof TransferOperationSchema>;
export type TransferWindow = z.infer<typeof TransferWindowSchema>;
export type TransferWindowListResponse = z.infer<typeof TransferWindowListResponseSchema>;
export type RosterEntry = z.infer<typeof RosterEntrySchema>;
export type RosterTransaction = z.infer<typeof RosterTransactionSchema>;
export type RosterMutationOwnership = z.infer<typeof RosterMutationOwnershipSchema>;
export type RosterMutationSummary = z.infer<typeof RosterMutationSummarySchema>;
export type RosterMutationResponse = z.infer<typeof RosterMutationResponseSchema>;
export type SalaryRecalculationResponse = z.infer<typeof SalaryRecalculationResponseSchema>;
export type FinanceLedgerEntry = z.infer<typeof FinanceLedgerEntrySchema>;
export type FinanceLedgerListResponse = z.infer<typeof FinanceLedgerListResponseSchema>;
export type TeamRosterView = z.infer<typeof TeamRosterViewSchema>;
export type RosterPlayerCandidate = z.infer<typeof RosterPlayerCandidateSchema>;
export type RosterPlayerCandidateListResponse = z.infer<typeof RosterPlayerCandidateListResponseSchema>;
export type RosterPlayerCandidateQuery = z.infer<typeof RosterPlayerCandidateQuerySchema>;
export type MyLeagueTeamSummary = z.infer<typeof MyLeagueTeamSummarySchema>;
export type MyLeagueTeamListResponse = z.infer<typeof MyLeagueTeamListResponseSchema>;
export type MyLeagueTeamOverview = z.infer<typeof MyLeagueTeamOverviewSchema>;
export type FinanceLedgerDirection = z.infer<typeof FinanceLedgerDirectionSchema>;
export type FinanceSettlementCategory = z.infer<typeof FinanceSettlementCategorySchema>;
export type AcquirePlayerRequest = z.infer<typeof AcquirePlayerRequestSchema>;
export type ReleasePlayerRequest = z.infer<typeof ReleasePlayerRequestSchema>;
export type TransferPlayerRequest = z.infer<typeof TransferPlayerRequestSchema>;
export type UpgradePlayerCardRequest = z.infer<typeof UpgradePlayerCardRequestSchema>;
export type RecalculateLeagueSalaryRequest = z.infer<typeof RecalculateLeagueSalaryRequestSchema>;
export type EmergencyCorrectRosterRequest = z.infer<typeof EmergencyCorrectRosterRequestSchema>;
export type UpdateRosterLifecycleRequest = z.infer<typeof UpdateRosterLifecycleRequestSchema>;
export type RosterLifecycleUpdateResponse = z.infer<typeof RosterLifecycleUpdateResponseSchema>;
