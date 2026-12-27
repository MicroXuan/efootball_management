import type { Prisma } from '../generated/prisma/client.js';

// Both callers hold the device lock. A request can refresh visibility, never grant or reset access.
export function observeAdminCandidate(tx: Prisma.TransactionClient, deviceId: string, wechatContactId: string) {
  return tx.wechatAdminContact.upsert({
    where: { deviceId_wechatContactId: { deviceId, wechatContactId } },
    create: { deviceId, wechatContactId },
    update: { lastObservedAt: new Date() }
  });
}
