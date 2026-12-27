import { z } from 'zod';
import type { AdminAuthResponse } from '@efm/contracts';
import { AdminApiClient, ApiError, createAdminApiClient } from './api';

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const auth = (accessToken: string, refreshToken: string): AdminAuthResponse => ({
  accessToken,
  expiresInSeconds: 900,
  refreshToken,
  refreshExpiresInSeconds: 2_592_000,
  admin: {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'manager01',
    displayName: '赛事管理员',
    status: 'ACTIVE',
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    version: 1,
    createdAt: '2026-09-29T00:00:00.000Z',
    updatedAt: '2026-09-29T00:00:00.000Z'
  }
});

describe('AdminApiClient', () => {
  beforeEach(() => sessionStorage.clear());

  it('only remembers an account hint on an opted-in phone and restores and clears the cookie session', async () => {
    const { admin } = auth('access', 'r'.repeat(32));
    const session = { admin, accessToken: 'phone-token', expiresInSeconds: 900 };
    const identity = { admin, platformAdmin: true, leagueGrants: [] };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok(session)).mockResolvedValueOnce(ok(identity))
      .mockResolvedValueOnce(ok(session)).mockResolvedValueOnce(ok(identity)).mockResolvedValueOnce(ok({ ok: true }));
    await new AdminApiClient({ fetcher }).login({ username: 'manager01', password: 'my-password' }, true);
    expect(localStorage.getItem('efm.admin.mobile-account')).toBe(admin.id);
    expect(JSON.stringify(localStorage)).not.toContain('phone-token');
    expect(sessionStorage.getItem('efm.admin.refresh')).toBeNull();
    const client = new AdminApiClient({ fetcher });
    expect(await client.restore()).toEqual(identity);
    await client.logout();
    for (const [index, action] of ['login','refresh','logout'].entries()) {
      expect(fetcher).toHaveBeenNthCalledWith(index * 2 + 1, '/v1/admin/auth/mobile/' + action, expect.objectContaining({
        credentials: 'include', headers: expect.objectContaining({ 'x-efm-mobile': '1' })
      }));
    }
    expect(localStorage.getItem('efm.admin.mobile-account')).toBeNull();
    expect(await new AdminApiClient({ fetcher }).restore()).toBeNull();
  });

  it('sends production requests to the configured remote API origin', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ ok: true }));
    const client = createAdminApiClient('https://efm-api-staging.example.com/', fetcher);

    await client.request('/v1/health', { schema: z.object({ ok: z.literal(true) }) });

    expect(fetcher).toHaveBeenCalledWith(
      'https://efm-api-staging.example.com/v1/health',
      expect.any(Object)
    );
  });

  it('refreshes once after 401 and retries with the rotated in-memory access token', async () => {
    sessionStorage.setItem('efm.admin.refresh', 'r'.repeat(32));
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ error: { code: 'ADMIN_ACCESS_TOKEN_EXPIRED', message: 'expired', requestId: 'req-1' } }, 401))
      .mockResolvedValueOnce(ok(auth('new-access', 'n'.repeat(32))))
      .mockResolvedValueOnce(ok({ ok: true }));
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('old-access', 'r'.repeat(32)));

    await expect(client.request('/v1/private', { schema: z.object({ ok: z.literal(true) }) }))
      .resolves.toEqual({ ok: true });

    expect(fetcher).toHaveBeenNthCalledWith(1, '/v1/private', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer old-access' })
    }));
    expect(fetcher).toHaveBeenNthCalledWith(2, '/v1/admin/auth/refresh', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ refreshToken: 'r'.repeat(32) })
    }));
    expect(fetcher).toHaveBeenNthCalledWith(3, '/v1/private', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer new-access' })
    }));
    expect(fetcher.mock.calls.flatMap(([url]) => String(url))).not.toContain('old-access');
    expect(fetcher.mock.calls.flatMap(([url]) => String(url))).not.toContain('new-access');
  });

  it('uploads multipart files with authentication and lets the browser set the boundary', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ url: 'https://media.example/league.png' }));
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('access-token', 'r'.repeat(32)));
    const file = new File(['png'], 'league.png', { type: 'image/png' });

    await client.upload('/v1/admin/uploads/league-images', file, z.object({ url: z.url() }));

    const init = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get('file')).toBe(file);
    expect(init.headers).toEqual(expect.objectContaining({ Authorization: 'Bearer access-token' }));
    expect(init.headers).not.toEqual(expect.objectContaining({ 'Content-Type': expect.any(String) }));
  });

  it('authenticates local evidence objects without sending tokens to external signed URLs', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(new Blob(['image'], { type: 'image/png' })));
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('admin-access-token', 'r'.repeat(32)));
    const file = new File(['image'], 'evidence.png', { type: 'image/png' });
    await client.transferEvidence('/v1/admin/leagues/league-1/result-evidence/objects/key-1', file);
    await client.transferEvidence('http://localhost:3000/v1/admin/leagues/league-1/result-evidence/objects/key-2', file);
    await client.transferEvidence('https://storage.example/signed-upload', file);
    expect(fetcher).toHaveBeenNthCalledWith(1, '/v1/admin/leagues/league-1/result-evidence/objects/key-1',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer admin-access-token' }) }));
    expect(fetcher).toHaveBeenNthCalledWith(2, '/v1/admin/leagues/league-1/result-evidence/objects/key-2',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer admin-access-token' }) }));
    expect(fetcher).toHaveBeenNthCalledWith(3, 'https://storage.example/signed-upload',
      expect.objectContaining({ headers: expect.not.objectContaining({ Authorization: expect.any(String) }) }));
  });

  it('omits the admin token when a public request explicitly skips authentication', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ ok: true }));
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('admin-access-token', 'r'.repeat(32)));

    await client.request('/v1/leagues/league-1', {
      skipAuth: true,
      schema: z.object({ ok: z.literal(true) })
    });

    expect(fetcher).toHaveBeenCalledWith('/v1/leagues/league-1', expect.objectContaining({
      headers: expect.not.objectContaining({ Authorization: expect.any(String) })
    }));
  });

  it('returns a safe typed error without echoing server secrets', async () => {
    const secret = 'access-secret-that-must-not-render';
    const fetcher = vi.fn().mockResolvedValue(ok({
      error: { code: 'INTERNAL_ERROR', message: `failed with ${secret}`, requestId: 'req-safe' }
    }, 500));
    const client = new AdminApiClient({ fetcher });

    const error = await client.request('/v1/failure', { schema: z.object({ ok: z.boolean() }) })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'INTERNAL_ERROR', requestId: 'req-safe', status: 500 });
    expect(String((error as Error).message)).not.toContain(secret);
  });

  it('uses one refresh request for concurrent 401 responses', async () => {
    sessionStorage.setItem('efm.admin.refresh', 'r'.repeat(32));
    let releaseRefresh!: (response: Response) => void;
    const pendingRefresh = new Promise<Response>((resolve) => { releaseRefresh = resolve; });
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/v1/admin/auth/refresh') return pendingRefresh;
      const privateCalls = fetcher.mock.calls.filter(([url]) => String(url) === '/v1/private').length;
      return Promise.resolve(privateCalls <= 2
        ? ok({ error: { code: 'ADMIN_ACCESS_TOKEN_EXPIRED' } }, 401)
        : ok({ ok: true }));
    });
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('old-access', 'r'.repeat(32)));

    const first = client.request('/v1/private', { schema: z.object({ ok: z.literal(true) }) });
    const second = client.request('/v1/private', { schema: z.object({ ok: z.literal(true) }) });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    releaseRefresh(ok(auth('new-access', 'n'.repeat(32))));

    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(fetcher.mock.calls.filter(([url]) => String(url) === '/v1/admin/auth/refresh')).toHaveLength(1);
  });

  it('does not revive a session when an earlier refresh resolves after logout', async () => {
    sessionStorage.setItem('efm.admin.refresh', 'r'.repeat(32));
    let releaseRefresh!: (response: Response) => void;
    const pendingRefresh = new Promise<Response>((resolve) => { releaseRefresh = resolve; });
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/v1/private') return Promise.resolve(ok({ error: { code: 'ADMIN_ACCESS_TOKEN_EXPIRED' } }, 401));
      if (path === '/v1/admin/auth/refresh') return pendingRefresh;
      if (path === '/v1/admin/auth/logout') return Promise.resolve(ok({ ok: true }));
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('old-access', 'r'.repeat(32)));

    const privateRequest = client.request('/v1/private', { schema: z.object({ ok: z.literal(true) }) });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await client.logout();
    releaseRefresh(ok(auth('revived-access', 'n'.repeat(32))));

    await expect(privateRequest).rejects.toMatchObject({ code: 'ADMIN_SESSION_EXPIRED' });
    expect(sessionStorage.getItem('efm.admin.refresh')).toBeNull();
  });

  it('clears the session and broadcasts expiry when refresh is rejected', async () => {
    sessionStorage.setItem('efm.admin.refresh', 'r'.repeat(32));
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ error: { code: 'ADMIN_ACCESS_TOKEN_EXPIRED' } }, 401))
      .mockResolvedValueOnce(ok({ error: { code: 'ADMIN_REFRESH_TOKEN_INVALID' } }, 401))
      .mockResolvedValueOnce(ok({ ok: true }));
    const client = new AdminApiClient({ fetcher });
    client.accept(auth('old-access', 'r'.repeat(32)));
    const expired = vi.fn();
    client.onSessionExpired(expired);

    await expect(client.request('/v1/private', { schema: z.object({ ok: z.literal(true) }) }))
      .rejects.toMatchObject({ code: 'ADMIN_REFRESH_TOKEN_INVALID' });
    expect(expired).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('efm.admin.refresh')).toBeNull();

    await client.request('/v1/public', { schema: z.object({ ok: z.literal(true) }) });
    expect(fetcher).toHaveBeenNthCalledWith(3, '/v1/public', expect.objectContaining({
      headers: expect.not.objectContaining({ Authorization: expect.any(String) })
    }));
  });
});

describe('workbench handoff', () => {
  const url = '/mobile?from=mini#wb=' + 'a'.repeat(43);
  beforeEach(() => {
    window.history.replaceState(null, '', url);
    sessionStorage.setItem('efm.admin.refresh', 'other-browser-session');
    localStorage.setItem('efm.admin.mobile-account', 'unrelated');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    sessionStorage.clear();
  });

  it('clears the fragment, redeems once on double mount and never persists or refreshes a scoped token', async () => {
    const identity = { admin: auth('a','b').admin, platformAdmin: true, leagueGrants: [] };
    const fetcher = vi.fn().mockResolvedValueOnce(ok({ accessToken: 'workbench-only' }))
      .mockResolvedValueOnce(ok(identity)).mockResolvedValueOnce(ok({}, 401));
    const client = new AdminApiClient({ fetcher });
    expect(location.hash).toBe('');
    expect(client.workbenchOnly).toBe(true);
    expect(await Promise.all([client.restore(),client.restore()])).toEqual([identity,identity]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1, '/v1/admin/auth/workbench/exchange', expect.objectContaining({
      method: 'POST', credentials: 'omit', body: JSON.stringify({ ticket: 'a'.repeat(43) })
    }));
    expect(fetcher).toHaveBeenNthCalledWith(2, '/v1/admin/auth/me', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer workbench-only' })
    }));
    const expired = vi.fn();
    client.onSessionExpired(expired);
    await expect(client.request('/v1/admin/platform/leagues', { schema: z.unknown() })).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveBeenCalledOnce();
    expect(await client.restore()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem('efm.admin.refresh')).toBe('other-browser-session');
    expect(localStorage.getItem('efm.admin.mobile-account')).toBe('unrelated');
  });

  it('never restores a browser identity on a stale or stripped ticket', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(ok({},401));
    expect(await new AdminApiClient({ fetcher }).restore()).toBeNull();
    expect(await new AdminApiClient({ fetcher }).restore()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
