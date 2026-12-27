import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// Only the trial deployment is enabled. Never take a target URL from navigation parameters.
const trialOrigin = 'https://efm-admin-dev-cloud1-d0g1gwk2aefd9f1e8.webapps.tcloudbase.com';

@Injectable()
export class WorkbenchDomainService {
  private last?: { value: boolean; until: number };
  private pending: Promise<boolean> | undefined;

  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  async ready(): Promise<boolean> {
    if (!this.config.get<string[]>('ADMIN_WEB_ORIGINS')?.includes(trialOrigin)
        || this.config.get<string>('WECHAT_GATEWAY_MODE') !== 'http') return false;
    if (this.last && this.last.until > Date.now()) return this.last.value;
    if (!this.pending) {
      this.pending = this.check().catch(() => false).then(value => {
        this.last = { value, until: Date.now() + (value ? 300000 : 60000) };
        this.pending = undefined;
        return value;
      });
    }
    return this.pending;
  }

  private async check(): Promise<boolean> {
    const signal = AbortSignal.timeout(4500);
    const post = async (url: string, body: object) => {
      const response = await fetch(url, {
        method: 'POST', signal, redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error('Domain check unavailable');
      return await response.json() as Record<string, unknown>;
    };
    const auth = await post('https://api.weixin.qq.com/cgi-bin/stable_token', {
      grant_type: 'client_credential', appid: this.config.getOrThrow<string>('WECHAT_APP_ID'),
      secret: this.config.getOrThrow<string>('WECHAT_APP_SECRET'), force_refresh: false
    });
    if (typeof auth.access_token !== 'string' || !auth.access_token) return false;
    // This API uses the same path for read and write. It must always be called with action=get.
    const response = await post('https://api.weixin.qq.com/wxa/setwebviewdomain?access_token=' + encodeURIComponent(auth.access_token),
      { action: 'get' });
    return response.errcode === 0 && Array.isArray(response.webviewdomain)
      && response.webviewdomain.some((domain: unknown) => typeof domain === 'string'
        && [trialOrigin, trialOrigin.slice(8)].includes(domain.toLowerCase().replace(/\/$/, '')));
  }
}
