import type { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { MobileActivity } from '@efm/contracts';

const labels: Record<string, string> = {
  'admin.competition-result.record': '录入比分', 'admin.competition-result.advance': '裁定晋级',
  ROSTER_PLAYER_TRANSFERRED: '球员转会', TRANSFER_PROPOSAL_REVIEWED: '转会审核',
  TRANSFER_WINDOW_CREATED: '新增转会窗口', TRANSFER_WINDOW_UPDATED: '修改转会窗口',
  'admin.player-auction.start': '开始拍卖', 'admin.player-auction.pause': '暂停拍卖',
  'admin.player-auction.resume': '继续拍卖', 'admin.player-auction.cancel': '取消拍卖',
  'admin.player-auction.recover': '恢复拍卖', 'admin.player-auction.review': '拍卖审核'
};
const meta = (value: Prisma.JsonValue) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = (value: unknown) => typeof value === 'string' ? value : '';
const price = (value: unknown) => typeof value === 'number' ? value.toLocaleString('zh-CN') + ' 资金' : '';
const score = (h: unknown, a: unknown) => typeof h === 'number' && typeof a === 'number' ? h + ' : ' + a : '';
const join = (...items: string[]) => items.filter(Boolean).join(' · ');
const transition = (a: string, b: string) => [a, b].filter(Boolean).join(' → ');

// Keep the platform audit endpoint private. Resolve only allowlisted business fields within this league.
export async function recentLeagueActivity(db: PrismaService, leagueId: string): Promise<MobileActivity> {
  const logs = await db.auditLog.findMany({
    where: { leagueId, actorAdminId: { not: null }, action: { in: Object.keys(labels) } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20,
    select: { id: true, createdAt: true, actorAdmin: { select: { displayName: true } },
      action: true, resourceId: true, metadata: true, reason: true }
  });
  if (!logs.length) return { items: [] };
  const ids = (prefix: string) => logs.filter(l => l.action.startsWith(prefix) && l.resourceId).map(l => l.resourceId!);
  const values = (...keys: string[]) => logs.flatMap(l => keys.map(k => text(meta(l.metadata)[k]))).filter(Boolean);
  const matchIds = ids('admin.competition-result.');
  const auctionIds = ids('admin.player-auction.');
  const teamIds = values('sourceTeamId', 'targetTeamId', 'sourceLeagueTeamId', 'targetLeagueTeamId', 'computedWinnerTeamId', 'reviewedWinnerTeamId');
  const owners = [...ids('ROSTER_PLAYER_TRANSFERRED'), ...values('ownershipId')];
  const previous = values('previousResultVersionId');
  const [matches, results, teams, players, batches, lots, windows] = await Promise.all([
    matchIds.length ? db.competitionMatch.findMany({
      where: { id: { in: matchIds }, stage: { competition: { season: { leagueId } } } },
      select: { id: true, roundNumber: true, homeParticipant: { select: { id: true, displayNameSnapshot: true } },
        awayParticipant: { select: { id: true, displayNameSnapshot: true } } }
    }) : [],
    previous.length ? db.matchResultVersion.findMany({
      where: { id: { in: previous }, matchId: { in: matchIds }, match: { stage: { competition: { season: { leagueId } } } } },
      select: { id: true, homeScore: true, awayScore: true, matchId: true }
    }) : [],
    teamIds.length ? db.leagueTeam.findMany({ where: { leagueId, id: { in: teamIds } }, select: { id: true, name: true } }) : [],
    owners.length ? db.leaguePlayerOwnership.findMany({ where: { leagueId, id: { in: owners } }, select: {
      id: true, footballPlayer: { select: { nameZh: true, nameEn: true, shortName: true } }
    } }) : [],
    auctionIds.length ? db.playerAuctionBatch.findMany({ where: { leagueId, id: { in: auctionIds } }, select: { id: true, name: true } }) : [],
    auctionIds.length ? db.playerAuctionLot.findMany({ where: { batch: { leagueId }, id: { in: auctionIds } },
      select: { id: true, playerNameSnapshot: true, batch: { select: { name: true } } } }) : [],
    ids('TRANSFER_WINDOW_').length ? db.transferWindow.findMany({ where: { season: { leagueId }, id: { in: ids('TRANSFER_WINDOW_') } },
      select: { id: true, name: true, season: { select: { displayName: true } } } }) : []
  ]);
  const team = (id: unknown) => teams.find(t => t.id === id)?.name ?? '';
  return { items: logs.map(log => {
    const m = meta(log.metadata);
    const id = log.resourceId;
    let title = labels[log.action]!;
    let subject = '';
    let change = '';
    if (log.action.startsWith('admin.competition-result.')) {
      const match = matches.find(v => v.id === id);
      const winner = (value: unknown) => {
        if (!match || !value) return '';
        const p = [match.homeParticipant,match.awayParticipant].find(p => p.id === value);
        return p ? p.displayNameSnapshot + ' 晋级' : '';
      };
      if (match) subject = '第 ' + match.roundNumber + ' 轮 · ' + match.homeParticipant.displayNameSnapshot + ' vs ' + match.awayParticipant.displayNameSnapshot;
      const prev = results.find(r => r.id === m.previousResultVersionId && r.matchId === id);
      const old = prev ? score(prev.homeScore, prev.awayScore) : winner(m.previousWinnerParticipantId);
      if (log.action.endsWith('.record')) title = m.disputeId ? '裁定争议' : m.corrected || old ? '修正比分' : title;
      change = transition(old, score(m.homeScore, m.awayScore) || winner(m.winnerParticipantId));
    } else if (log.action.startsWith('TRANSFER_WINDOW_')) {
      const w = windows.find(w => w.id === id);
      subject = w ? join(w.season.displayName, w.name) : '';
    } else if (log.action.startsWith('admin.player-auction.')) {
      const lot = lots.find(v => v.id === id);
      subject = lot ? join(lot.batch.name, lot.playerNameSnapshot) : batches.find(b => b.id === id)?.name ?? '';
      if (m.decision) {
        title = m.decision === 'ADJUST' ? '调整成交' : m.decision === 'VOID' ? '作废成交' : '审核成交';
        const before = join(team(m.computedWinnerTeamId), price(m.computedPrice));
        const after = m.decision === 'VOID' ? '作废' : join(team(m.reviewedWinnerTeamId), price(m.reviewedPrice)) || '流拍';
        change = before === after ? after : transition(before, after);
      }
    } else {
      const player = players.find(p => p.id === (m.ownershipId ?? id))?.footballPlayer;
      subject = player?.nameZh ?? player?.nameEn ?? player?.shortName ?? '';
      if (m.decision) title = m.decision === 'APPROVE' ? '批准转会' : '驳回转会';
      change = join(transition(team(m.sourceLeagueTeamId ?? m.sourceTeamId),team(m.targetLeagueTeamId ?? m.targetTeamId)),price(m.amountMinor));
    }
    return { id: log.id, at: log.createdAt.toISOString(), actor: log.actorAdmin?.displayName ?? '管理员',
      title, subject, change, reason: log.reason };
  }) };
}
