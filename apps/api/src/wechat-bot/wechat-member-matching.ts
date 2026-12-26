import type { WechatTeamCandidate } from '@efm/contracts';

export type TeamOwner = {
  id: string;
  name: string;
  ownerAlias: string;
  league: { name: string };
  owner: { id: string; displayName: string; publicUserNo: string | null };
};

function normalize(value: string) {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

// Only whole names or delimited components. "张三" must not select "张三丰".
export function matchTeamOwners(nickname: string | null, teams: TeamOwner[]): WechatTeamCandidate[] {
  const name = normalize(nickname ?? '');
  if (!name) return [];
  const parts = new Set(name.split(/[\s()【】[\]·|/、_—-]+/u).filter(part => part.length >= 2));
  const matches: WechatTeamCandidate[] = [];
  for (const team of teams) {
    const reasons: string[] = [];
    for (const [label, field] of [['用户昵称', team.owner.displayName], ['联赛称呼', team.ownerAlias], ['球队名称', team.name]] as const) {
      const value = normalize(field);
      if (!value) continue;
      if (name === value) reasons.push(label + '相同');
      else if (parts.has(value)) reasons.push('群昵称含' + label);
    }
    if (team.owner.publicUserNo && parts.has(team.owner.publicUserNo)) reasons.push('用户编号相同');
    if (reasons.length) matches.push({
      teamId: team.id, teamName: team.name, leagueName: team.league.name, ownerAlias: team.ownerAlias,
      userId: team.owner.id, userName: team.owner.displayName, publicUserNo: team.owner.publicUserNo, reasons
    });
  }
  return matches.sort((a, b) => b.reasons.length - a.reasons.length || a.teamId.localeCompare(b.teamId));
}
