import { jest } from '@jest/globals';
import { WorkbenchDomainService } from './workbench-domain.service.js';

const origin = 'https://admin-dev.aixiaoxuan.top';
const service = (origins: string[] = [origin]) => new WorkbenchDomainService({
  get: (key: string) => key === 'ADMIN_WEB_ORIGINS' ? origins : 'http',
  getOrThrow: () => 'not-a-real-credential'
} as never);
afterEach(() => { jest.restoreAllMocks(); });

it('only checks the configured trial host for eligible callers, deduplicating and caching checks', async () => {
  const fetcher = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ access_token: 'example' }))
    .mockResolvedValueOnce(Response.json({ errcode: 0, webviewdomain: [origin + '/'] }));
  expect(await service(['https://elsewhere.example']).ready()).toBe(false);
  const subject = service();
  expect(await Promise.all([subject.ready(), subject.ready()])).toEqual([true, true]);
  expect(await subject.ready()).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1]?.[1]?.body).toEqual('{"action":"get"}');
});

it('falls back when WeChat is unavailable or a different domain is allowed', async () => {
  jest.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce(Response.json({ access_token: 'example' }))
    .mockResolvedValueOnce(Response.json({ errcode: 0, webviewdomain: [origin + '.example'] }));
  expect(await service().ready()).toBe(false);
  expect(await service().ready()).toBe(false);
});

it('does not treat the old default domain as verification of the new workbench domain', async () => {
  const oldOrigin = 'https://efm-admin-dev-cloud1-d0g1gwk2aefd9f1e8.webapps.tcloudbase.com';
  const fetcher = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ access_token: 'example' }))
    .mockResolvedValueOnce(Response.json({ errcode: 0, webviewdomain: [oldOrigin] }));
  expect(await service([oldOrigin]).ready()).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  const subject = service([oldOrigin, origin]);
  expect(await subject.ready('custom')).toBe(false);
  expect(await subject.ready('legacy')).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
