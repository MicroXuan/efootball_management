import { Body, Controller, ForbiddenException, HttpCode, Inject, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminLoginRequestSchema, type AdminAuthResponse, type AdminLoginRequest } from '@efm/contracts';
import { ZodValidationPipe } from '../common/validation/zod-validation.pipe.js';
import { AdminAuthService } from './admin-auth.service.js';

type BrowserRequest = { headers: Record<string, string | undefined>; ip?: string };
type BrowserResponse = { setHeader(name: string, value: string): void };
const COOKIE = '__Host-efm-mobile';
const week = 7 * 86400;

// Only the opt-in phone login uses cookies. All business requests still require a bearer token.
@Controller('admin/auth/mobile')
export class MobileSessionController {
  constructor(@Inject(AdminAuthService) private readonly auth: AdminAuthService, @Inject(ConfigService) private readonly config: ConfigService) {}

  private context(req: BrowserRequest, res: BrowserResponse) {
    const origin = req.headers.origin;
    if (!origin || !this.config.getOrThrow<string[]>('app.adminWebOrigins').includes(origin)
        || req.headers['x-efm-mobile'] !== '1') throw new ForbiddenException();
    res.setHeader('Cache-Control', 'no-store');
    return { ...(req.ip ? { ipAddress: req.ip } : {}), ...(req.headers['user-agent'] ? { userAgent: req.headers['user-agent'] } : {}) };
  }

  private read(req: BrowserRequest) {
    const pair = (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(COOKIE + '='));
    return pair?.slice(COOKIE.length + 1);
  }

  private set(res: BrowserResponse, token: string, lifetime: number) {
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Max-Age=${lifetime}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`);
  }

  private send(res: BrowserResponse, auth: AdminAuthResponse) {
    this.set(res, auth.refreshToken, Math.min(week, auth.refreshExpiresInSeconds));
    return { admin: auth.admin, accessToken: auth.accessToken, expiresInSeconds: auth.expiresInSeconds };
  }

  @Post('login')
  @HttpCode(200)
  async login(@Body(new ZodValidationPipe(AdminLoginRequestSchema)) body: AdminLoginRequest,
    @Req() req: BrowserRequest, @Res({ passthrough: true }) res: BrowserResponse) {
    const ctx = this.context(req, res);
    const auth = await this.auth.login(body.username, body.password, ctx);
    const old = this.read(req);
    if (old) await this.auth.logout(old);
    return this.send(res, auth);
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: BrowserRequest, @Res({ passthrough: true }) res: BrowserResponse) {
    const ctx = this.context(req, res);
    const token = this.read(req);
    if (!token) throw new UnauthorizedException();
    return this.send(res, await this.auth.refresh(token, ctx));
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: BrowserRequest, @Res({ passthrough: true }) res: BrowserResponse) {
    this.context(req, res);
    this.set(res, '', 0);
    const token = this.read(req);
    if (token) await this.auth.logout(token);
    return { ok: true };
  }
}
