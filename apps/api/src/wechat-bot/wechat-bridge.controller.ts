import { WechatObservedMembersBatchSchema, type WechatObservedMembersBatch } from '@efm/contracts';
import { WechatObservedMembersService } from './wechat-observed-members.service.js';
import { Body, Controller, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WechatBridgeHeartbeat, WechatInboundBatch, WechatOutboxAck, WechatOutboxClaimRequest } from '@efm/contracts';
import {
  ResourceIdSchema,
  WechatBridgeHeartbeatSchema,
  WechatInboundBatchSchema,
  WechatOutboxAckSchema,
  WechatOutboxClaimRequestSchema
} from '@efm/contracts';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { WechatBridgeAuthGuard } from './wechat-bridge-auth.guard.js';
import type { BridgeRequest } from './wechat-bridge-auth.guard.js';
import { WechatBridgeService } from './wechat-bridge.service.js';
import { WechatOutboxService } from './wechat-outbox.service.js';

@Controller('wechat-bot/bridge')
@UseGuards(WechatBridgeAuthGuard)
export class WechatBridgeController {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(WechatBridgeService) private readonly bridge: WechatBridgeService,
    @Inject(WechatOutboxService) private readonly outbox: WechatOutboxService,
    @Inject(WechatObservedMembersService) private readonly members: WechatObservedMembersService
  ) {}

  @Post('heartbeat')
  @HttpCode(200)
  heartbeat(
    @Req() request: BridgeRequest,
    @Body(new ZodValidationPipe(WechatBridgeHeartbeatSchema)) body: WechatBridgeHeartbeat
  ) {
    return this.bridge.heartbeat(request.bridgePrincipal!.deviceId, body);
  }

  // Do not fall back to the legacy heartbeat on older servers. It revokes bindings on account changes.
  @Post('agent-wechat/heartbeat')
  @HttpCode(200)
  agentHeartbeat(
    @Req() request: BridgeRequest,
    @Body(new ZodValidationPipe(WechatBridgeHeartbeatSchema)) body: WechatBridgeHeartbeat
  ) {
    return this.bridge.heartbeat(request.bridgePrincipal!.deviceId, body, 'agent-wechat');
  }

  @Post('observed-members')
  @HttpCode(200)
  observedMembers(@Req() request: BridgeRequest, @Body(new ZodValidationPipe(WechatObservedMembersBatchSchema)) body: WechatObservedMembersBatch) {
    return this.members.accept(request.bridgePrincipal!.deviceId, body);
  }

  @Post('messages')
  @HttpCode(200)
  messages(
    @Req() request: BridgeRequest,
    @Body(new ZodValidationPipe(WechatInboundBatchSchema)) body: WechatInboundBatch
  ) {
    return this.bridge.acceptBatch(request.bridgePrincipal!.deviceId, body);
  }

  @Post('outbox/claim')
  @HttpCode(200)
  async claim(
    @Req() request: BridgeRequest,
    @Body(new ZodValidationPipe(WechatOutboxClaimRequestSchema)) body: WechatOutboxClaimRequest
  ) {
    const { deviceId, tokenHash, wechatVersion } = request.bridgePrincipal!;
    // The deployed trial Windows bridge has a 15s timeout but predates Prefer.
    // Keep other builds and release environments on explicit opt-in.
    const legacyTrial = request.headers.prefer === undefined
      && wechatVersion === '4.1.15.56'
      && this.config.get('WECHAT_MINIPROGRAM_ENV_VERSION') === 'trial';
    if (!legacyTrial && request.headers.prefer !== 'wait=10') return this.outbox.claim(deviceId, body.limit);

    const disconnect = new AbortController();
    const cancel = () => disconnect.abort();
    const response = request.res;
    if (response?.destroyed) return { messages: [] };
    response?.once('close', cancel);
    try {
      return await this.outbox.waitAndClaim(deviceId, body.limit, tokenHash, disconnect.signal);
    } finally {
      response?.off('close', cancel);
    }
  }

  @Post('outbox/:id/ack')
  @HttpCode(200)
  ack(
    @Req() request: BridgeRequest,
    @Param('id', new ZodValidationPipe(ResourceIdSchema)) id: string,
    @Body(new ZodValidationPipe(WechatOutboxAckSchema)) body: WechatOutboxAck
  ) {
    return this.outbox.ack(request.bridgePrincipal!.deviceId, id, body);
  }
}
