import { ConfigService } from '@nestjs/config';
import { trialWorkbench } from '../admin-auth/workbench-access.js';
import { Body, Controller, Get, Header, Inject, Patch, Query, UseGuards } from '@nestjs/common';
import type { UpdateProfileRequest } from '@efm/contracts';
import { UpdateProfileRequestSchema } from '@efm/contracts';
import { CurrentUser } from '../common/auth/current-user.decorator.js';
import type { CurrentUser as AuthenticatedUser } from '../common/auth/current-user.decorator.js';
import { JwtAuthGuard } from '../common/auth/jwt-auth.guard.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { WorkbenchDomainService } from './workbench-domain.service.js';
import { UsersService } from './users.service.js';

@Controller('me')
@UseGuards(JwtAuthGuard)
export class UsersController {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(WorkbenchDomainService) private readonly domain: WorkbenchDomainService
  ) {}

  @Get('workbench')
  @Header('Cache-Control', 'private, no-store')
  async workbench(@CurrentUser() user: AuthenticatedUser, @Query('entry') entry?: string) {
    const link = await this.users.workbenchLink(user.id);
    const custom = entry === 'custom';
    const webViewReady = !!link && await this.domain.ready(custom ? 'custom' : 'legacy');
    return { available: !!link, webViewReady,
      ...(custom && link?.ssoGrantId && trialWorkbench(this.config) ? { sso: true } : {}) };
  }

  @Get()
  getCurrent(@CurrentUser() user: AuthenticatedUser) {
    return this.users.getCurrent(user.id);
  }

  @Patch()
  updateCurrent(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(UpdateProfileRequestSchema)) body: UpdateProfileRequest
  ) {
    return this.users.updateCurrent(user.id, body);
  }
}
