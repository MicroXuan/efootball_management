import { z } from 'zod';
import { ResourceIdSchema as id } from './common.js';

export const MobilePlayerQuerySchema = z.object({
  q: z.string().trim().min(1).max(80),
  after: id.optional()
});
export const MobilePlayerListSchema = z.object({
  items: z.array(z.object({
    ownershipId: id, teamId: id, teamNumber: z.number().nullable(), teamName: z.string(),
    playerName: z.string(), cardName: z.string(), cardId: id, externalId: z.string(),
    overall: z.number(), salaryMinor: z.number(), version: z.number().int()
  })),
  nextCursor: id.nullable()
});
export type MobilePlayer = z.infer<typeof MobilePlayerListSchema>['items'][number];

export const MobileOverviewSchema = z.object({
  seasonId: id, asOf: z.iso.datetime(),
  window: z.object({ name: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime() }).nullable(),
  auctions: z.array(z.object({
    id, name: z.string(), recovery: z.boolean(),
    pending: z.array(z.object({ id, name: z.string(), order: z.number() }))
  })),
  disputes: z.array(z.object({
    matchId: id, ready: z.boolean(), deadline: z.iso.datetime(),
    homeScore: z.number(), awayScore: z.number(), submittedBy: z.string(),
    evidence: z.array(z.object({ id, role: z.string() }))
  }))
});
export type MobileOverview = z.infer<typeof MobileOverviewSchema>;

export const MobileActivitySchema = z.object({
  items: z.array(z.object({
    id, at: z.iso.datetime(), actor: z.string(), title: z.string(), subject: z.string(),
    change: z.string(), reason: z.string().nullable()
  }))
});
export type MobileActivity = z.infer<typeof MobileActivitySchema>;
