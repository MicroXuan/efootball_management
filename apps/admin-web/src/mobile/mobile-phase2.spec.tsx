import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import type { AdminApi } from '../lib/api';
import type { Fixture } from './mobile-data';
import { MobileHome } from './mobile-home';
import { DirectTransfer } from './mobile-transfer';
import { PlayerSearch } from './player-search';
import { QuickScores } from './quick-scores';
import { parseScoreBatch } from './score-import';

const fixture = (id: string, roundNumber = 1) => ({
  competition: { id: 'c', seasonId: 's', name: '春季联赛', status: 'IN_PROGRESS' },
  match: { id, roundNumber, competitionId: 'c', matchNumber: 1, status: 'SCHEDULED', version: 2,
    homeParticipant: { teamName: '甲队', teamShortName: '甲', teamNumber: 1 },
    awayParticipant: { teamName: '乙队', teamShortName: '乙', teamNumber: 2 } }
}) as Fixture;
const apiFor = (request: unknown) => ({ request } as AdminApi);

it('uses whole aliases, chat timestamps, rounds and home order without interpreting a two-digit score as a time', () => {
  const first = fixture('one');
  const next = fixture('two', 2);
  const batch = parseScoreBatch('21:30\n小明：\n[21:30] 老王：第1轮 乙 １：３ 甲\r\n第1轮 甲队3-1乙队\n第2轮 甲队 10:11 乙队\n甲 4:5 乙\n其他 2:1 乙', [first, next]);
  expect(batch.ready).toMatchObject([{ fixture: first, home: '3', away: '1', reversed: true }, { fixture: next, home: '10', away: '11' }]);
  expect(batch.duplicates).toBe(1);
  expect(batch.issues.map(item => item.choices.length)).toEqual([2,0]);
});

it('leaves conflicting, finished, disputed and knockout draw rows for review', () => {
  const done = fixture('done', 2), disputed = fixture('disputed', 3), cup = fixture('cup', 4);
  Object.assign(done.match, { officialResult: { homeScore: 1, awayScore: 2 } });
  Object.assign(disputed.match, { status: 'DISPUTED' });
  Object.assign(cup.competition, { format: 'SINGLE_ELIMINATION' });
  Object.assign(cup.match, { stageCode: 'FINAL' });
  const { ready, issues } = parseScoreBatch('第1轮 甲 1:2 乙\n第1轮 乙 1:2 甲\n第2轮 甲 1:3 乙\n第3轮 甲 2:1 乙\n第4轮 甲 1:1 乙', [fixture('one'), done, disputed, cup]);
  expect(ready).toEqual([]);
  expect(issues.map(item => item.choices.length)).toEqual([0,0,0,2]);
  expect(issues[0].message).toContain('已有赛果 1 : 2');
});

it('requires one explicit choice for ambiguous rounds and only submits the selected match after preview', async () => {
  const request = vi.fn().mockResolvedValue({});
  render(<ConfigProvider theme={{ token: { motion: false } }}><QuickScores leagueId="l" api={apiFor(request)} items={[fixture('one'), fixture('two',2)]} onClose={vi.fn()}/></ConfigProvider>);
  fireEvent.change(screen.getByLabelText('批量粘贴比分'), { target: { value: '乙 3:1 甲\n路人：收到' } });
  fireEvent.click(screen.getByText('匹配比分'));
  expect(screen.getByRole('button', { name: /核对比分/ })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('第1条选择场次和比分'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: /核对比分/ }));
  await waitFor(() => expect(screen.getByText('未处理的 1 条消息不会提交。')).toBeVisible());
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /确认提交/ }));
  await screen.findByText(/已保存 1 场/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toMatch(/two\/results$/);
  expect(request.mock.calls[0][1].body).toMatchObject({ homeScore: 1, awayScore: 3 });
});

it('ignores an older player lookup, separates same-name cards and passes the correct ownership', async () => {
  const player = { playerName: '小王', teamName: '甲队', ownershipId: 'one', cardName: '标准', salaryMinor: 100 };
  let late!: (page: unknown) => void;
  const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce({ items: [player], nextCursor: 'next' })
    .mockResolvedValueOnce({ items: [{ ...player, teamName: '乙队', ownershipId: 'two', cardName: '高光' }] });
  const select = vi.fn();
  render(<PlayerSearch leagueId="l" api={apiFor(request)} onSelect={select} />);
  const field = screen.getByLabelText('全联赛球员搜索');
  fireEvent.change(field, { target: { value: 'old' } });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  fireEvent.change(field, { target: { value: '小王' } });
  fireEvent.click(await screen.findByText('显示更多球员'));
  late({ items: [] });
  fireEvent.click(await screen.findByRole('button', { name: '转会 小王 乙队 高光' }));
  expect(request.mock.calls[2][0]).toContain('&after=next');
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ ownershipId: 'two' }));
});

it('blocks a stale card selection when the roster changed', async () => {
  const request = vi.fn(async (path: string) => path.includes('/teams?') ? { items: [{ id: 't', name: '甲' }] }
    : { entries: [{ id: 'p', status: 'ACTIVE', leagueTeamId: 't', version: 5, currentPlayerCardId: 'new' }], operations: { TRANSFER: true } });
  render(<DirectTransfer leagueId="l" seasonId="s" api={apiFor(request)} onSaved={vi.fn()}
    initial={{ source: 't', ownership: 'p', version: 4, cardId: 'old' }} />);
  await screen.findByText(/归属或卡片已变化/);
  expect(screen.getByRole('button', { name: '核对转会' })).toBeDisabled();
});

it('separates future and disputed fixtures, gates evidence collection, filters reviews by season and links to pending lots', async () => {
  const one = fixture('one');
  const request = vi.fn(async (path: string) => {
    if (path.includes('/competitions?')) return { items: [one.competition] };
    if (path.endsWith('/matches')) return [one.match, { ...fixture('next').match, plannedAt: '2027-03-01T12:00:00Z' }, fixture('conflict').match];
    if (path.endsWith('/transfer-proposals')) return { items: [{ status: 'PENDING_ADMIN', seasonId: 'other' }] };
    if (path.includes('/mobile/overview')) return { seasonId: 's', asOf: '2026-12-27T12:00:00Z',
      window: { startsAt: '2026-12-27T11:00:00Z', endsAt: '2026-12-27T16:00:00Z' },
      auctions: [{ id: 'batch', name: '补拍', recovery: true, pending: [{ name: '队长', order: 2 }] }],
      disputes: [{ matchId: 'conflict', homeScore: 2, awayScore: 1, ready: false, submittedBy: 'HOME', evidence: [], deadline: '2026-12-28T08:00:00Z' }] };
    if (path.endsWith('/activity')) return { items: Array.from({ length: 4 }, (_, i) => ({ id: String(i), title: '修正比分', actor: '组委会', at: '2026-12-27T12:00:00Z', change: '1:2 → 2:1' })) };
    throw Error(path);
  });
  render(<MemoryRouter><MobileHome leagueId="l" seasonId="s" api={apiFor(request)} /></MemoryRouter>);
  await screen.findByText('4 项待办');
  expect(screen.getByText(/转会开放中/)).toBeVisible();
  expect(screen.getAllByText('1:2 → 2:1')).toHaveLength(3);
  fireEvent.click(screen.getByText(/查看 4 条/));
  expect(screen.getAllByText('组委会')).toHaveLength(4);
  fireEvent.click(screen.getByRole('button', { name: /待录比分/ }));
  expect(screen.getByText(/另有 1 场/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /拍卖审核/ }));
  expect(screen.getByRole('link', { name: /队长/ })).toHaveAttribute('href', '/mobile/l/auctions?batch=batch&pending=1');
  fireEvent.click(screen.getByRole('button', { name: /比赛争议/ }));
  fireEvent.click(screen.getByText(/提交比分/));
  await screen.findByText(/暂不能裁定/);
  fireEvent.change(screen.getByLabelText('录入或修正原因'), { target: { value: '尚在举证' } });
  expect(screen.getByRole('button', { name: '核对比分' })).toBeDisabled();
});
