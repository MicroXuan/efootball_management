import { AllowWorkbench } from '../admin-auth/workbench-access.js';
import { Body, Controller, Get, Headers, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  CreateLeagueTeamRequestSchema,
  LeagueTeamAdminListStatusSchema,
  LeagueTeamLifecycleRequestSchema,
  ChangeTeamShellRequestSchema,
  RefreshTeamShellRequestSchema,
  ResourceIdSchema,
  SwapTeamShellRequestSchema,
  TransferTeamShellRequestSchema,
  UpdateLeagueTeamRequestSchema,
  type ChangeTeamShellRequest,
  type ParsedCreateLeagueTeamRequest,
  type LeagueTeamAdminListStatus,
  type LeagueTeamLifecycleRequest,
  type RefreshTeamShellRequest,
  type SwapTeamShellRequest,
  type TransferTeamShellRequest,
  type UpdateLeagueTeamRequest
} from '@efm/contracts';
import { AdminAuthGuard } from '../admin-auth/admin-auth.guard.js';
import { CurrentAdmin } from '../admin-auth/current-admin.decorator.js';
import type { CurrentAdminIdentity } from '../admin-auth/current-admin.decorator.js';
import { AdminScopeGuard } from '../admin/admin-scope.guard.js';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { LeagueError } from '../leagues/league.errors.js';
import { LeagueTeamsService } from './league-teams.service.js';
import { LeagueTeamShellsService } from './league-team-shells.service.js';

@Controller('admin/leagues/:leagueId/teams')
@UseGuards(AdminAuthGuard, AdminScopeGuard)
export class AdminLeagueTeamsController {
  constructor(
    @Inject(LeagueTeamsService) private readonly teams: LeagueTeamsService,
    @Inject(LeagueTeamShellsService) private readonly shells: LeagueTeamShellsService
  ) {}

  @AllowWorkbench()
  @Get()
  list(
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Query('status', new ZodValidationPipe(LeagueTeamAdminListStatusSchema.optional().default('ACTIVE')))
    status: LeagueTeamAdminListStatus
  ) {
    return this.teams.listForLeague(leagueId, status);
  }

  @Get(':teamId')
  get(
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string
  ) {
    return this.teams.getAdminDetail(teamId, leagueId);
  }

  @Post(':teamId/archive')
  archive(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(LeagueTeamLifecycleRequestSchema)) body: LeagueTeamLifecycleRequest
  ) {
    return this.teams.archive(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post(':teamId/restore')
  restore(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(LeagueTeamLifecycleRequestSchema)) body: LeagueTeamLifecycleRequest
  ) {
    return this.teams.restore(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post()
  create(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(CreateLeagueTeamRequestSchema)) body: ParsedCreateLeagueTeamRequest
  ) {
    return this.teams.create(admin.id, leagueId, body, this.key(key));
  }

  @Patch(':teamId')
  update(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(UpdateLeagueTeamRequestSchema)) body: UpdateLeagueTeamRequest
  ) {
    return this.teams.update(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post(':teamId/shell/change')
  changeShell(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(ChangeTeamShellRequestSchema)) body: ChangeTeamShellRequest
  ) {
    return this.shells.changeShell(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post(':teamId/shell/refresh')
  refreshShell(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(RefreshTeamShellRequestSchema)) body: RefreshTeamShellRequest
  ) {
    return this.shells.refreshShell(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post(':teamId/shell/transfer')
  transferShell(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Param('teamId', new ZodValidationPipe(ResourceIdSchema)) teamId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(TransferTeamShellRequestSchema)) body: TransferTeamShellRequest
  ) {
    return this.shells.transferShell(admin.id, leagueId, teamId, body, this.key(key));
  }

  @Post('shell/swap')
  swapShells(
    @CurrentAdmin() admin: CurrentAdminIdentity,
    @Param('leagueId', new ZodValidationPipe(ResourceIdSchema)) leagueId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(SwapTeamShellRequestSchema)) body: SwapTeamShellRequest
  ) {
    return this.shells.swapShells(admin.id, leagueId, body, this.key(key));
  }

  private key(value: string | undefined) {
    if (!value?.trim()) {
      throw new LeagueError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required', 400);
    }
    return value;
  }
}
