import { jest } from '@jest/globals';
import type { WechatBridgeHeartbeat } from '@efm/contracts';
import type { PrismaService } from '../database/prisma.service.js';
import { WechatBridgeService } from './wechat-bridge.service.js';

const heartbeat: WechatBridgeHeartbeat = {
  wechatAccountId: 'agent-robot', wechatVersion: 'agent-wechat/4.15.0',
  loginStatus: 'LOGGED_IN', screenLocked: false, outboundQueueDepth: 0, observedGroups: []
};

function fixture(device: { wechatVersion: string | null, wechatAccountId: string | null }) {
  const update = jest.fn(async () => ({}));
  const revoke = jest.fn(async () => ({}));
  const tx = {
    $queryRaw: jest.fn(async () => []),
    wechatBotDevice: { findUniqueOrThrow: async () => device, update },
    wechatGroupBinding: { findFirst: async () => ({ id: 'windows-group' }) },
    wechatIdentityBinding: { updateMany: revoke }
  };
  const prisma = {
    $transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx),
    wechatGroupBinding: { findMany: async () => [] }
  } as unknown as PrismaService;
  return { service: new WechatBridgeService(prisma), update, revoke };
}

it('rejects accidental Windows device reuse before any binding or heartbeat write', async () => {
  for (const wechatAccountId of ['windows-robot', 'agent-robot']) {
    const { service, update, revoke } = fixture({ wechatVersion: '4.1.15.50', wechatAccountId });
    await expect(service.heartbeat('device', heartbeat, 'agent-wechat')).rejects.toMatchObject({
      response: { code: 'BRIDGE_CHANNEL_CONFLICT' }
    });
    expect(update).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  }
});

it('reserves the Agent WeChat route for independent devices and pins the verified account', async () => {
  const device = { wechatVersion: null as string | null, wechatAccountId: null as string | null };
  const { service, update, revoke } = fixture(device);
  await expect(service.heartbeat('device', heartbeat)).rejects.toThrow();
  await expect(service.heartbeat('device', heartbeat, 'agent-wechat')).resolves.toMatchObject({ enabledGroups: [] });
  Object.assign(device, heartbeat);
  await expect(service.heartbeat('device', { ...heartbeat, wechatAccountId: 'other' }, 'agent-wechat')).rejects.toThrow();
  await expect(service.heartbeat('device', { ...heartbeat, wechatVersion: '4.1' })).rejects.toThrow();
  await expect(service.heartbeat('device', heartbeat, 'agent-wechat')).resolves.toMatchObject({ enabledGroups: [] });
  expect(update).toHaveBeenCalledTimes(2);
  expect(revoke).not.toHaveBeenCalled();
});

it('declines a pilot that observes a group served by another active device', async () => {
  const { service, update } = fixture({ wechatVersion: null, wechatAccountId: null });
  const body = { ...heartbeat, observedGroups: [{ wechatGroupId: 'shared@chatroom', displayName: '联赛群' }] };
  await expect(service.heartbeat('device', body, 'agent-wechat')).rejects.toMatchObject({
    response: { code: 'AGENT_GROUP_IN_USE' }
  });
  expect(update).not.toHaveBeenCalled();
});
