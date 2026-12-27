import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AdminApi } from '../lib/api';
import { parseFixtureScore, QuickScores } from './quick-scores';
import type { Fixture } from './mobile-data';
import { AuctionAction } from './mobile-auctions';

const fixture = (id: string, home: string, away: string) => ({
  competition: { id: 'c', name: '联赛', status: 'IN_PROGRESS' },
  match: { id, competitionId: 'c', version: 5, roundNumber: 1,
    homeParticipant: { teamName: home, teamNumber: 1 }, awayParticipant: { teamName: away, teamNumber: 2 } }
}) as Fixture;
const first = fixture('a', '甲队', '乙队');
const second = fixture('b', '丙队', '丁队');

it('normalizes pasted results, handles reverse order and blocks ambiguous and decided fixtures', () => {
  expect(parseFixtureScore('报分 乙队 １：３ 甲队', [first])).toMatchObject({ fixture: first, home: '3', away: '1' });
  expect(parseFixtureScore('1号 2比0 2号', [first])).toMatchObject({ home: '2', away: '0' });
  expect(parseFixtureScore('甲队 3:1 乙队', [first, first])).toMatchObject({ error: expect.stringContaining('多场') });
  const done = { ...first, match: { ...first.match, officialResult: {} } } as Fixture;
  expect(parseFixtureScore('甲队3:1乙队', [done])).toMatchObject({ error: expect.stringContaining('已有赛果') });
  expect(parseFixtureScore('甲队 3:1 乙队\n丙队 2:0 丁队', [first, second])).toHaveProperty('error');
});

it('keeps unsaved rows and retries only the failed score using the same key', async () => {
  const request = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
  render(<QuickScores api={{ request } as unknown as AdminApi} leagueId="l" items={[first, second]} onClose={vi.fn()} />);
  screen.getAllByLabelText(/进球数/).forEach((el, index) => fireEvent.change(el, { target: { value: String(index) } }));
  await userEvent.click(screen.getByRole('button', { name: /核对比分.*2/ }));
  expect(request).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: /确认提交.*2/ }));
  await screen.findByRole('alert');
  expect(request.mock.calls[0][1].body).toMatchObject({ homeScore: 0, awayScore: 1, expectedVersion: 5 });
  await userEvent.click(screen.getByRole('button', { name: /确认提交.*1/ }));
  await screen.findByText(/已保存 2 场/);
  expect(request.mock.calls.map(([path]) => path.split('/').at(-2))).toEqual(['a','b','b']);
  expect(request.mock.calls[1][1].headers).toEqual(request.mock.calls[2][1].headers);
});

it.each(['start', 'pause', 'resume', 'cancel', 'recover', 'CONFIRM', 'ADJUST', 'VOID'] as const)('confirms auction action %s against the correct version', async (action) => {
  const team = { id: '11111111-1111-4111-8111-111111111111', name: '新队' };
  const request = vi.fn(async (path: string) => path.includes('/teams?') ? { items: [team], nextCursor: null } : {});
  const success = vi.fn();
  const lot = ['CONFIRM','ADJUST','VOID'].includes(action) ? { id: 'lot', version: 4, bids: [], startingPrice: 10, status: 'PENDING_REVIEW' } : undefined;
  render(<AuctionAction api={{ request } as unknown as AdminApi} batch={{ name: '拍卖', leagueId: 'l', version: 7 } as never}
    choice={{ action, lot: lot as never }} url="/batch" group="竞拍群" close={vi.fn()} success={success} />);
  const submit = screen.getByRole('button', { name: /^确认/ });
  if (['cancel','recover','ADJUST','VOID'].includes(action)) {
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText('操作原因'), '核实');
  }
  if (action === 'ADJUST') {
    await screen.findByRole('option', { name: /新队/ });
    await userEvent.selectOptions(screen.getByLabelText('成交球队'), team.id);
  }
  await userEvent.click(submit);
  await waitFor(() => expect(success).toHaveBeenCalledOnce());
  expect(request).toHaveBeenLastCalledWith(lot ? '/batch/lots/lot/review' : '/batch/' + action,
    expect.objectContaining({ method: 'POST', headers: { 'Idempotency-Key': expect.any(String) },
      body: expect.objectContaining({ expectedVersion: lot ? 4 : 7, ...(lot ? { decision: action } : {}) }) }));
});
