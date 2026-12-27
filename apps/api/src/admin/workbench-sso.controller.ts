import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Body, Controller, ForbiddenException, Header, Headers, HttpCode, Inject, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { AdminAuthGuard } from '../admin-auth/admin-auth.guard.js';
import { CurrentAdmin, type CurrentAdminIdentity } from '../admin-auth/current-admin.decorator.js';
import { AllowWorkbench, eligibleSso, trialWorkbench, WORKBENCH_ORIGIN } from '../admin-auth/workbench-access.js';
import { WECHAT_GATEWAY, type WechatGateway } from '../auth/wechat.gateway.js';
import { CurrentUser, type CurrentUser as User } from '../common/auth/current-user.decorator.js';
import { JwtAuthGuard } from '../common/auth/jwt-auth.guard.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { PrismaService } from '../database/prisma.service.js';
import { AuditLogService } from './audit-log.service.js';

const Issue = z.object({ code: z.string().min(1).max(256) }).strict();
const Exchange = z.object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const hash = (ticket: string) => createHash('sha256').update(ticket).digest('hex');

@Controller()
export class WorkbenchSsoController {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(WECHAT_GATEWAY) private readonly wechat: WechatGateway,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(AuditLogService) private readonly audit: AuditLogService
  ) {}

  @Post('me/workbench/ticket')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async issue(@CurrentUser() user: User, @Body(new ZodValidationPipe(Issue)) body: z.infer<typeof Issue>) {
    if (!trialWorkbench(this.config)) throw new ForbiddenException();
    const link = await this.db.adminWorkbenchLink.findFirst({
      where: { ...eligibleSso(), userId: user.id },
      select: { ssoGrantId: true, user: { select: { wechatOpenId: true } } }
    });
    if (!link?.ssoGrantId) throw new ForbiddenException();
    // Require a fresh wx.login proof, never an openId supplied by a client.
    const identity = await this.wechat.exchangeCode(body.code);
    if (identity.openId !== link.user.wechatOpenId) throw new ForbiddenException();
    const ticket = randomBytes(32).toString('base64url');
    const changed = await this.db.adminWorkbenchLink.updateMany({
      where: { ...eligibleSso(), userId: user.id, ssoGrantId: link.ssoGrantId },
      data: { ticketHash: hash(ticket), ticketExpiresAt: new Date(Date.now() + 30_000) }
    });
    if (changed.count !== 1) throw new ForbiddenException();
    return { ticket };
  }

  @Post('admin/auth/workbench/exchange')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async exchange(@Headers('origin') origin: string, @Body(new ZodValidationPipe(Exchange)) body: z.infer<typeof Exchange>) {
    if (!trialWorkbench(this.config) || origin !== WORKBENCH_ORIGIN) throw new ForbiddenException();
    const ticketHash = hash(body.ticket);
    const sessionId = randomUUID();
    return this.db.$transaction(async tx => {
      const link = await tx.adminWorkbenchLink.findUnique({
        where: { ticketHash }, select: { adminId: true, userId: true }
      });
      if (!link) throw new UnauthorizedException();
      // A conditional write is the single-use boundary, even across API replicas.
      const consumed = await tx.adminWorkbenchLink.updateMany({
        where: { ...eligibleSso(), adminId: link.adminId, ticketHash, ticketExpiresAt: { gt: new Date() } },
        data: { ticketHash: null, ticketExpiresAt: null, sessionId }
      });
      if (consumed.count !== 1) throw new UnauthorizedException();
      await this.audit.record(tx, { actorAdminId: link.adminId, action: 'admin.workbench.login',
        resourceType: 'AdminAccount', resourceId: link.adminId, metadata: { userId: link.userId } });
      const accessToken = await this.jwt.signAsync({ sub: link.adminId, actor: 'WORKBENCH', sid: sessionId },
        { secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'), expiresIn: '2h' });
      return { accessToken };
    });
  }

  @Post('admin/auth/workbench/logout')
  @UseGuards(AdminAuthGuard)
  @AllowWorkbench()
  @HttpCode(200)
  async logout(@CurrentAdmin() admin: CurrentAdminIdentity) {
    if (!admin.workbenchSessionId) throw new ForbiddenException();
    await this.db.adminWorkbenchLink.updateMany({
      where: { adminId: admin.id, sessionId: admin.workbenchSessionId },
      data: { sessionId: null, ticketHash: null, ticketExpiresAt: null }
    });
    return { ok: true };
  }
}
