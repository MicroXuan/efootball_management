import { jest } from '@jest/globals';
import { MobileWorkbenchController } from './mobile-workbench.controller.js';
const id = (n: number) => '0000000' + n + '-1234-4234-8234-123456789012';
const now = new Date();

it('reports scoped before/after scores without returning raw audit metadata', async () => {
  const findMany = jest.fn(async () => [{ id: id(1), createdAt: now, resourceId: id(2), actorAdmin: { displayName: '裁判' },
    action: 'admin.competition-result.record', reason: '核验', metadata: {
      previousResultVersionId: id(3), corrected: true, homeScore: 0, awayScore: 3, privateValue: 'not for clients'
    } }]);
  const controller = new MobileWorkbenchController({
    auditLog: { findMany }, competitionMatch: { findMany: async () => [{ id: id(2), roundNumber: 2,
      homeParticipant: { displayNameSnapshot: '主队' }, awayParticipant: { displayNameSnapshot: '客队' } }] },
    matchResultVersion: { findMany: async () => [{ id: id(3), matchId: id(2), homeScore: 1, awayScore: 0 }] }
  } as never, {} as never);
  const result = await controller.activity(id(4));
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ leagueId: id(4) }), take: 20 }));
  expect(result.items[0]).toMatchObject({ change: '1 : 0 → 0 : 3', title: '修正比分', actor: '裁判' });
  expect(JSON.stringify(result)).not.toContain('not for clients');
});

it('distinguishes auction recovery from pending reviews and limits evidence to active disputes', async () => {
  const findFirst = jest.fn(async () => null);
  const controller = new MobileWorkbenchController({
    leagueSeason: { findFirst: async () => ({ id: id(3) }) }, transferWindow: { findFirst },
    playerAuctionBatch: { findMany: async () => [{ id: id(4), name: '拍卖', status: 'RECOVERY_REQUIRED',
      lots: [{ id: id(5), playerNameSnapshot: '球员', displayOrder: 1 }] }] },
    matchResultDispute: { findMany: async () => [{ matchId: id(2), status: 'EVIDENCE_COLLECTION',
      evidenceDeadlineAt: new Date(Date.now() - 1000), triggerResultVersion: { homeScore: 2, awayScore: 0, submissionSide: 'HOME' }, evidence: [] }] },
    matchResultEvidence: { findFirst }
  } as never, {} as never);
  const view = await controller.overview(id(1), id(3));
  expect(view.auctions[0]).toMatchObject({ recovery: true, pending: [{ name: '球员' }] });
  expect(view.disputes[0]).toMatchObject({ ready: true, awayScore: 0 });
  await expect(controller.evidence(id(1),id(7))).rejects.toMatchObject({ code: 'EVIDENCE_NOT_FOUND' });
  expect(findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ status: 'ACTIVE', id: id(7), dispute: expect.objectContaining({ activeKey: { not: null } }) })
  }));
});
