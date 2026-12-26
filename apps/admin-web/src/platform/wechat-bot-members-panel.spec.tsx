import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, it, expect } from 'vitest';
import { WechatBotMembersPanel } from './wechat-bot-members-panel';
import type { AdminApi } from '../lib/api';

const member = { id: 'm1', deviceId: 'd1', wechatGroupId: 'g@chatroom', groupName: '联赛群', wechatContactId: 'wxid_abc', displayName: null, lastObservedAt: '2026-10-26T10:00:00Z', binding: null };
it.each(['', '本人已核实'])('confirms a zero-prefixed user with optional reason %j', async (reason) => {
  const writes: unknown[] = [];
  const request = vi.fn(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (options?.method === 'PUT') { writes.push(options.body); return { binding: {} }; }
    if (path.includes('observed-groups')) return { items: [] };
    if (path.includes('user-candidates')) return { user: { id: 'u1', publicUserNo: '001234', displayName: '张三', teams: [{ name: '利物浦', leagueName: '冠军联赛' }] } };
    return { items: [member], nextCursor: null };
  });
  const user = userEvent.setup();
  render(<WechatBotMembersPanel deviceId="d1" deviceName="联赛机器人" api={{ request } as unknown as AdminApi} />);
  await screen.findByText('昵称暂不可用');
  await user.click(screen.getByRole('button', { name: '关联用户' }));
  await user.type(screen.getByLabelText('用户编号'), '001234');
  await user.click(screen.getByRole('button', { name: '查找用户' }));
  await screen.findByText(/张三/);
  expect(writes).toHaveLength(0);
  if (reason) await user.type(screen.getByLabelText('核实说明（选填）'), reason);
  await user.click(screen.getByRole('button', { name: '确认关联' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({ userId: 'u1', observedMemberId: 'm1', expectedBindingId: null, expectedVersion: null, reason });
  expect(request.mock.calls.some(([path]) => path.includes('publicUserNo=001234'))).toBe(true);
});

it('does not let a late response from a previous device replace the current list', async () => {
  let resolveOld!: (value: unknown) => void;
  const request = vi.fn((path: string) => {
    if (path.includes('observed-groups')) return Promise.resolve({ items: [] });
    return path.includes('/d1/') ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve({ items: [{ ...member, id: 'm2', deviceId: 'd2', displayName: '新设备成员' }], nextCursor: null });
  });
  const api = { request } as unknown as AdminApi;
  const { rerender } = render(<WechatBotMembersPanel deviceId="d1" api={api} />);
  rerender(<WechatBotMembersPanel deviceId="d2" api={api} />);
  await screen.findByText('新设备成员');
  resolveOld({ items: [{ ...member, displayName: '旧设备成员' }], nextCursor: null });
  await waitFor(() => expect(screen.queryByText('旧设备成员')).not.toBeInTheDocument());
  expect(screen.getByText('新设备成员')).toBeInTheDocument();
});

it('requires explicit selection and review, skipping ambiguous names and avoiding duplicate owners', async () => {
  const user = userEvent.setup();
  const candidate = { teamId: 't1', userId: 'u1', userName: '小王', publicUserNo: '000001', teamName: '球队', leagueName: '联赛', ownerAlias: '王', reasons: ['用户昵称相同'] };
  const other = { ...candidate, userId: 'u2', teamId: 't2', publicUserNo: '000002' };
  const items = [
    { ...member, displayName: '小王', suggestions: [candidate, other] },
    { ...member, id: 'm2', wechatContactId: 'wx2', displayName: '小王', suggestions: [candidate] },
    { ...member, id: 'm3', wechatContactId: 'wx3', displayName: '小杨', suggestions: [{ ...candidate, userName: '小杨', teamId: 't3', userId: 'u3' }] }
  ];
  const writes: unknown[] = [];
  const request = vi.fn(async (path: string, options: { method?: string; body?: unknown }) => {
    if (options.method === 'PUT') { writes.push(options.body); return { count: 2 }; }
    return { items: path.includes('observed-groups') ? [] : items, nextCursor: null };
  });
  render(<WechatBotMembersPanel deviceId="d1" api={{ request } as unknown as AdminApi} />);
  expect(await screen.findByRole('button', { name: '批量关联（0）' })).toBeDisabled();
  await user.click(screen.getByText('仅选本页唯一匹配（1）'));
  const boxes = screen.getAllByRole('checkbox');
  expect(boxes[3]).toBeChecked();
  await user.click(boxes[0]!);
  expect(boxes[2]).toBeDisabled();
  await user.click(screen.getByText('批量关联（2）'));
  expect(writes).toEqual([]);
  await user.click(screen.getByText('确认批量关联'));
  await screen.findByText('已关联 2 名成员。');
  expect(writes).toEqual([{ idempotencyKey: expect.any(String), items: [
    { observedMemberId: 'm1', teamId: 't1', userId: 'u1', expectedDisplayName: '小王' },
    { observedMemberId: 'm3', teamId: 't3', userId: 'u3', expectedDisplayName: '小杨' }
  ] }]);
});
