import { SetMetadata } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '../generated/prisma/client.js';

export const WORKBENCH_ORIGIN = 'https://admin-dev.aixiaoxuan.top';
export const WORKBENCH_ACCESS = 'auth:workbench';
export const AllowWorkbench = () => SetMetadata(WORKBENCH_ACCESS, true);

export function trialWorkbench(config: ConfigService) {
  return config.get('WECHAT_MINIPROGRAM_ENV_VERSION') === 'trial'
    && (config.get('NODE_ENV') === 'test' || (config.get('WECHAT_GATEWAY_MODE') === 'http'
      && config.get<string[]>('ADMIN_WEB_ORIGINS')?.includes(WORKBENCH_ORIGIN) === true));
}

export const eligibleWorkbench = {
  user: { status: 'ACTIVE' },
  admin: { status: 'ACTIVE', OR: [
    { platformRole: 'PLATFORM_ADMIN' },
    { leagueRoles: { some: { role: 'LEAGUE_MANAGER', revokedAt: null, league: { isDeleted: false } } } }
  ] }
} satisfies Prisma.AdminWorkbenchLinkWhereInput;

export function eligibleSso() {
  return {
    ...eligibleWorkbench, ssoGrantId: { not: null },
    admin: { ...eligibleWorkbench.admin, AND: [
      { OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }] }
    ] }
  } satisfies Prisma.AdminWorkbenchLinkWhereInput;
}

export const clearWorkbenchAccess = {
  ssoGrantId: null, ticketHash: null, ticketExpiresAt: null, sessionId: null
};
