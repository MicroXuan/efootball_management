import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BadRequestException, Inject, Injectable, NotFoundException, type OnModuleDestroy, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { WechatConversationType, WechatOutboxAck, WechatOutboxClaimResponse } from '@efm/contracts';
import { PrismaService } from '../database/prisma.service.js';
import { WECHAT_BOT_CONFIG } from './wechat-bot.config.js';
import type { WechatBotRuntimeConfig } from './wechat-bot.config.js';
import { PLAYER_AUCTION_RECOVERY_HOOK, type PlayerAuctionRecoveryHook } from '../player-auctions/player-auction-recovery.hook.js';

export type EnqueueWechatMessageInput = {
  deviceId: string;
  targetType: WechatConversationType;
  targetId: string;
  businessKey: string;
  text: string;
  priority?: number;
  scheduledAt?: Date;
};

@Injectable()
export class WechatOutboxService implements OnModuleDestroy {
  private readonly waiters = new Map<string, AbortController>();
  private stopping = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WECHAT_BOT_CONFIG) private readonly config: WechatBotRuntimeConfig,
    @Optional() @Inject(ModuleRef) private readonly moduleRef?: ModuleRef
  ) {}

  async enqueue(input: EnqueueWechatMessageInput) {
    try {
      const message = await this.prisma.wechatOutboxMessage.create({
        data: {
          deviceId: input.deviceId,
          targetType: input.targetType,
          targetId: input.targetId,
          businessKey: input.businessKey,
          text: input.text,
          priority: input.priority ?? 100,
          scheduledAt: input.scheduledAt ?? new Date()
        }
      });
      if (message.scheduledAt <= new Date()) this.waiters.get(input.deviceId)?.abort();
      return message;
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')) throw error;
      return this.prisma.wechatOutboxMessage.findUniqueOrThrow({ where: { businessKey: input.businessKey } });
    }
  }

  onModuleDestroy() {
    this.stopping = true;
    for (const waiter of this.waiters.values()) waiter.abort();
    this.waiters.clear();
  }

  async waitAndClaim(deviceId: string, limit: number, tokenHash: string, disconnected: AbortSignal): Promise<WechatOutboxClaimResponse> {
    if (this.stopping || disconnected.aborted) return { messages: [] };
    const deadline = Date.now() + 10_000;
    // Supersede a disconnected proxy's pending request on reconnect.
    this.waiters.get(deviceId)?.abort();
    const wake = new AbortController();
    this.waiters.set(deviceId, wake);
    const signal = AbortSignal.any([wake.signal, disconnected]);
    const cancelled = () => disconnected.aborted || this.waiters.get(deviceId) !== wake;
    try {
      while (!cancelled()) {
        // Other replicas, transactional auction writes, scheduled retries and expired
        // leases have no local wake-up. Never hold a connection while sleeping.
        const now = new Date();
        const ready = wake.signal.aborted || await this.prisma.wechatOutboxMessage.findFirst({
          where: { deviceId, OR: [
            { status: 'PENDING', scheduledAt: { lte: now } },
            { status: 'LEASED', leaseExpiresAt: { lte: now } }
          ] },
          select: { id: true }
        });
        if (cancelled()) break;
        if (ready) return await this.claim(deviceId, limit, { tokenHash, cancelled });
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          await sleep(Math.min(400, remaining), undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
      return { messages: [] };
    } finally {
      if (this.waiters.get(deviceId) === wake) this.waiters.delete(deviceId);
    }
  }

  async claim(deviceId: string, limit: number, wait?: { tokenHash: string; cancelled: () => boolean }): Promise<WechatOutboxClaimResponse> {
    const device = await this.prisma.wechatBotDevice.findUnique({
      where: { id: deviceId },
      select: { status: true, circuitStatus: true, tokenHash: true, screenLocked: true, loginStatus: true }
    });
    if (!device || device.status !== 'ACTIVE' || device.circuitStatus === 'OPEN') return { messages: [] };
    if (wait && (wait.cancelled() || device.tokenHash !== wait.tokenHash
      || device.screenLocked || device.loginStatus !== 'LOGGED_IN')) return { messages: [] };

    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.config.outboxLeaseMs);
    const leaseOwner = `${deviceId}:${randomUUID()}`;
    return this.prisma.$transaction(async (transaction) => {
      await transaction.wechatOutboxMessage.updateMany({
        where: { deviceId, status: 'LEASED', leaseExpiresAt: { lte: now } },
        data: { status: 'PENDING', leaseOwner: null, leaseExpiresAt: null }
      });
      const candidates = await transaction.wechatOutboxMessage.findMany({
        where: { deviceId, status: 'PENDING', scheduledAt: { lte: now } },
        orderBy: [{ priority: 'desc' }, { scheduledAt: 'asc' }, { id: 'asc' }],
        take: limit
      });
      const claimed = [];
      for (const candidate of candidates) {
        const countdown = /^auction:([^:]+):epoch:(\d+):countdown:(\d+)$/.exec(candidate.businessKey);
        if (countdown) {
          const lot = await transaction.playerAuctionLot.findUnique({
            where: { id: countdown[1]! },
            select: { status: true, deadlineAt: true, deadlineEpoch: true, lastCountdownMark: true }
          });
          const epoch = Number(countdown[2]);
          const mark = Number(countdown[3]);
          const valid = lot?.status === 'ACTIVE'
            && lot.deadlineEpoch === epoch
            && lot.lastCountdownMark === mark
            && Boolean(lot.deadlineAt && lot.deadlineAt.getTime() > now.getTime());
          if (!valid) {
            await transaction.wechatOutboxMessage.updateMany({
              where: { id: candidate.id, status: 'PENDING' },
              data: { status: 'FAILED', failureCode: 'STALE_AUCTION_COUNTDOWN', failureMessage: 'Countdown epoch is no longer current' }
            });
            continue;
          }
        }
        const updated = await transaction.wechatOutboxMessage.updateMany({
          where: { id: candidate.id, status: 'PENDING' },
          data: { status: 'LEASED', leaseOwner, leaseExpiresAt }
        });
        if (updated.count === 1) claimed.push(candidate);
      }
      return {
        messages: claimed.map((message) => ({
          id: message.id,
          targetType: message.targetType,
          targetId: message.targetId,
          text: message.text,
          priority: message.priority,
          scheduledAt: message.scheduledAt.toISOString()
        }))
      };
    });
  }

  async ack(deviceId: string, messageId: string, input: WechatOutboxAck) {
    const message = await this.prisma.wechatOutboxMessage.findUnique({ where: { id: messageId } });
    if (!message || message.deviceId !== deviceId) {
      throw new NotFoundException({ code: 'WECHAT_OUTBOX_NOT_FOUND', message: 'Outbox message not found' });
    }
    if (input.status === 'SENT') {
      if (!input.readbackMessageId) {
        throw new BadRequestException({ code: 'WECHAT_READBACK_REQUIRED', message: 'A read-back message id is required' });
      }
      return this.prisma.wechatOutboxMessage.update({
        where: { id: message.id },
        data: {
          status: 'SENT',
          readbackMessageId: input.readbackMessageId,
          sentAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          failureCode: null,
          failureMessage: null
        }
      });
    }

    if (input.status === 'AMBIGUOUS') {
      const [updated] = await this.prisma.$transaction([
        this.prisma.wechatOutboxMessage.update({
          where: { id: message.id },
          data: {
            status: 'FAILED',
            attemptCount: message.attemptCount + 1,
            failureCode: input.errorCode,
            failureMessage: input.errorMessage,
            leaseOwner: null,
            leaseExpiresAt: null
          }
        }),
        this.prisma.wechatBotDevice.update({
          where: { id: deviceId },
          data: {
            circuitStatus: 'OPEN',
            circuitReason: `${input.errorCode}: ${input.errorMessage}`.slice(0, 512),
            circuitOpenedAt: new Date()
          }
        })
      ]);
      await this.recovery()?.onBridgeUnavailable(deviceId, 'SEND_CIRCUIT_OPEN');
      return updated;
    }

    const attemptCount = message.attemptCount + 1;
    if (attemptCount >= this.config.outboxMaxAttempts) {
      const [updated] = await this.prisma.$transaction([
        this.prisma.wechatOutboxMessage.update({
          where: { id: message.id },
          data: {
            status: 'FAILED',
            attemptCount,
            failureCode: input.errorCode,
            failureMessage: input.errorMessage,
            leaseOwner: null,
            leaseExpiresAt: null
          }
        }),
        this.prisma.wechatBotDevice.update({
          where: { id: deviceId },
          data: {
            circuitStatus: 'OPEN',
            circuitReason: `${input.errorCode}: ${input.errorMessage}`.slice(0, 512),
            circuitOpenedAt: new Date()
          }
        })
      ]);
      await this.recovery()?.onBridgeUnavailable(deviceId, 'SEND_CIRCUIT_OPEN');
      return updated;
    }

    return this.prisma.wechatOutboxMessage.update({
      where: { id: message.id },
      data: {
        status: 'PENDING',
        attemptCount,
        failureCode: input.errorCode,
        failureMessage: input.errorMessage,
        scheduledAt: new Date(Date.now() + Math.min(60_000, 1_000 * 2 ** (attemptCount - 1))),
        leaseOwner: null,
        leaseExpiresAt: null
      }
    });
  }

  private recovery() {
    return this.moduleRef?.get<PlayerAuctionRecoveryHook>(PLAYER_AUCTION_RECOVERY_HOOK, { strict: false });
  }
}
