import { matchTeamOwners } from './wechat-member-matching.js';

const team = { id: 'a', name: '阿哈尔', league: { name: '联赛' }, ownerAlias: '梅西',
  owner: { id: 'owner', publicUserNo: '001234', displayName: 'Dust' } };

it('matches complete normalized components and preserves leading zeros', () => {
  expect(matchTeamOwners('ＤＵＳＴ（梅西）-001234 阿哈尔', [team])[0]?.reasons).toHaveLength(4);
  for (const name of [null, '', 'Dusty', '1001234', '梅西西', '1234']) expect(matchTeamOwners(name, [team])).toEqual([]);
});

it('retains ambiguous candidates instead of silently choosing one', () => {
  expect(matchTeamOwners('梅西', [team, { ...team, id: 'b', owner: { ...team.owner, id: 'second' } }])).toHaveLength(2);
});
