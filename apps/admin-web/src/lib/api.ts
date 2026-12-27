import {
  AdminAuthResponseSchema,
  AdminMeResponseSchema,
  type AdminAuthResponse,
  type AdminLoginRequest,
  type AdminMeResponse
} from '@efm/contracts';
import { z } from 'zod';

const MOBILE_HINT = 'efm.admin.mobile-account';
const mobileAuth = AdminAuthResponseSchema.omit({ refreshToken: true, refreshExpiresInSeconds: true });
const mobilePost = { method: 'POST', credentials: 'include' as const, headers: { 'X-EFM-Mobile': '1' } };
function rememberedAccount() {
  try { return localStorage.getItem(MOBILE_HINT); } catch { return null; }
}

const REFRESH_TOKEN_KEY = 'efm.admin.refresh';

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type RequestOptions<T> = Omit<RequestInit, 'body'> & {
  schema: z.ZodType<T>;
  body?: unknown;
  skipAuth?: boolean;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(input: {
    status: number;
    code: string;
    requestId?: string;
    serverMessage?: string;
  }) {
    super(`后台请求失败（${input.code}）`);
    this.name = 'ApiError';
    this.status = input.status;
    this.code = input.code;
    this.requestId = input.requestId;
  }
}

export interface AdminApi {
  readonly workbenchOnly?: boolean;
  restore(): Promise<AdminMeResponse | null>;
  login(input: AdminLoginRequest, remember?: boolean): Promise<AdminMeResponse>;
  logout(): Promise<void>;
  onSessionExpired(listener: () => void): () => void;
  request<T>(path: string, options: RequestOptions<T>): Promise<T>;
  upload?<T>(path: string, file: File, schema: z.ZodType<T>): Promise<T>;
  transferEvidence?(url: string, file?: File, headers?: Record<string, string>): Promise<Blob | void>;
}

export class AdminApiClient implements AdminApi {
  private readonly fetcher: Fetcher;
  private readonly baseUrl: string;
  private accessToken: string | null = null;
  readonly workbenchOnly: boolean;
  private launchTicket: string | null = null;
  private workbenchRestore?: Promise<AdminMeResponse | null>;
  private mobileId: string | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private sessionGeneration = 0;
  private readonly sessionExpiredListeners = new Set<() => void>();

  constructor(options: { fetcher?: Fetcher; baseUrl?: string } = {}) {
    this.fetcher = options.fetcher ?? fetch.bind(globalThis);
    // Strip the fragment before mounting React or loading any deferred views.
    this.workbenchOnly = typeof window !== 'undefined' && window.location.pathname === '/mobile'
      && new URLSearchParams(window.location.search).get('from') === 'mini';
    if (this.workbenchOnly) {
      this.launchTicket = /^#wb=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)?.[1] ?? null;
      window.history.replaceState(null, '', '/mobile?from=mini');
    }
    this.baseUrl = options.baseUrl?.replace(/\/$/, '') ?? '';
  }

  accept(auth: AdminAuthResponse): void {
    this.sessionGeneration += 1;
    this.storeAuth(AdminAuthResponseSchema.parse(auth));
  }

  async login(input: AdminLoginRequest, remember = false): Promise<AdminMeResponse> {
    const generation = ++this.sessionGeneration;
    this.clearTokens();
    if (remember) {
      const result = await this.send('/v1/admin/auth/mobile/login', { ...mobilePost, body: input, schema: mobileAuth }, false);
      this.assertCurrentGeneration(generation);
      this.mobileId = result.admin.id;
      this.accessToken = result.accessToken;
      try { localStorage.setItem(MOBILE_HINT, result.admin.id); } catch { /* use this session only */ }
    } else {
      const response = await this.send('/v1/admin/auth/login', { method: 'POST', body: input, schema: AdminAuthResponseSchema }, false);
      this.assertCurrentGeneration(generation);
      try { localStorage.removeItem(MOBILE_HINT); } catch { /* storage disabled */ }
      this.storeAuth(response);
    }
    try {
      const identity = await this.me();
      this.assertCurrentGeneration(generation);
      return identity;
    } catch (error) {
      if (generation === this.sessionGeneration) this.invalidateSession(false);
      throw error;
    }
  }

  private async exchangeWorkbench(): Promise<AdminMeResponse | null> {
    const ticket = this.launchTicket;
    this.launchTicket = null;
    if (!ticket) return null;
    const generation = ++this.sessionGeneration;
    try {
      const result = await this.send('/v1/admin/auth/workbench/exchange', {
        method: 'POST', credentials: 'omit', cache: 'no-store', skipAuth: true,
        body: { ticket }, schema: z.object({ accessToken: z.string().min(1) })
      }, false);
      this.assertCurrentGeneration(generation);
      this.accessToken = result.accessToken;
      const me = await this.me();
      this.assertCurrentGeneration(generation);
      return me;
    } catch {
      if (generation === this.sessionGeneration) this.accessToken = null;
      return null;
    }
  }

  async restore(): Promise<AdminMeResponse | null> {
    // Strict Mode can run the mount effect twice. Never redeem a ticket twice or
    // restore an unrelated password/cookie session when the exchange fails.
    if (this.workbenchOnly) return this.workbenchRestore ??= this.exchangeWorkbench();
    if (!this.readRefreshToken()) this.mobileId = rememberedAccount();
    if (!this.readRefreshToken() && !this.mobileId) return null;
    const generation = this.sessionGeneration;
    try {
      await this.refresh();
      return await this.me();
    } catch (error) {
      // Keep a valid session across a temporary network outage. Never retry a rejected token.
      if (generation === this.sessionGeneration && this.isSessionRejection(error)) this.invalidateSession(false);
      return null;
    }
  }

  async logout(): Promise<void> {
    if (this.workbenchOnly) {
      const revoke = this.send('/v1/admin/auth/workbench/logout', {
        method: 'POST', credentials: 'omit', schema: z.object({ ok: z.literal(true) })
      }, false);
      this.invalidateSession(false);
      await revoke;
      return;
    }
    const refreshToken = this.readRefreshToken();
    const trusted = this.mobileId && this.mobileId === rememberedAccount();
    this.invalidateSession(false);
    if (trusted) {
      await this.send('/v1/admin/auth/mobile/logout', { ...mobilePost, schema: z.object({ ok: z.literal(true) }) }, false);
    } else if (refreshToken) {
      await this.send('/v1/admin/auth/logout', {
        method: 'POST',
        body: { refreshToken },
        schema: z.object({ ok: z.literal(true) })
      }, false);
    }
  }

  onSessionExpired(listener: () => void): () => void {
    this.sessionExpiredListeners.add(listener);
    return () => this.sessionExpiredListeners.delete(listener);
  }

  request<T>(path: string, options: RequestOptions<T>): Promise<T> {
    return this.send(path, options, !options.skipAuth);
  }

  upload<T>(path: string, file: File, schema: z.ZodType<T>): Promise<T> {
    const formData = new FormData();
    formData.append('file', file);
    return this.send(path, { method: 'POST', body: formData, schema }, true);
  }

  async transferEvidence(url: string, file?: File, headers: Record<string, string> = {}): Promise<Blob | void> {
    const target = new URL(url, typeof window === 'undefined' ? 'http://localhost' : window.location.href);
    const privateAdminRoute = target.pathname.includes('/v1/admin/leagues/')
      && target.pathname.includes('/result-evidence/objects/');
    const requestUrl = privateAdminRoute ? `${this.baseUrl}${target.pathname}${target.search}` : url;
    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
    const run = () => this.fetcher(requestUrl, {
      method: file ? 'PUT' : 'GET',
      headers: { ...headers, ...(file && !hasContentType ? { 'Content-Type': file.type } : {}),
        ...(privateAdminRoute && this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
      ...(file ? { body: file } : {}),
      cache: 'no-store'
    });
    let response = await run();
    if (this.workbenchOnly && response.status === 401 && privateAdminRoute) {
      this.invalidateSession(true);
    } else if (response.status === 401 && privateAdminRoute && (this.mobileId || this.readRefreshToken())) {
      await this.refresh();
      response = await run();
    }
    if (!response.ok) throw new ApiError({ status: response.status, code: 'EVIDENCE_TRANSFER_FAILED' });
    return file ? undefined : response.blob();
  }

  private me(): Promise<AdminMeResponse> {
    return this.send('/v1/admin/auth/me', { schema: AdminMeResponseSchema }, true);
  }

  private refresh(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const generation = this.sessionGeneration;
    const refreshToken = this.readRefreshToken();
    const id = this.mobileId;
    const rotate = async () => {
      this.assertCurrentGeneration(generation);
      if (id && rememberedAccount() === id) {
        const response = await this.send('/v1/admin/auth/mobile/refresh', { ...mobilePost, schema: mobileAuth }, false);
        this.assertCurrentGeneration(generation);
        if (response.admin.id !== id || id !== rememberedAccount()) throw new ApiError({ status: 401, code: 'ADMIN_SESSION_EXPIRED' });
        this.accessToken = response.accessToken;
      } else if (refreshToken) {
        const response = await this.send('/v1/admin/auth/refresh', {
          method: 'POST', body: { refreshToken }, schema: AdminAuthResponseSchema
        }, false);
        this.assertCurrentGeneration(generation);
        this.storeAuth(response);
      } else throw new ApiError({ status: 401, code: 'ADMIN_SESSION_EXPIRED' });
    };
    const request = id && globalThis.navigator?.locks ? navigator.locks.request('efm.admin.rotate', rotate).then(() => undefined) : rotate();
    const refreshRequest = request.catch((error: unknown) => {
      if (generation === this.sessionGeneration && this.isSessionRejection(error)) {
        this.invalidateSession(true);
      }
      throw error;
    }).finally(() => {
      if (this.refreshInFlight === refreshRequest) this.refreshInFlight = null;
    });
    this.refreshInFlight = refreshRequest;
    return refreshRequest;
  }

  private async send<T>(
    path: string,
    options: RequestOptions<T>,
    retryAfterRefresh: boolean
  ): Promise<T> {
    const { schema, body, headers: optionHeaders, skipAuth, ...requestInit } = options;
    const isMultipart = typeof FormData !== 'undefined' && body instanceof FormData;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(body === undefined || isMultipart ? {} : { 'Content-Type': 'application/json' }),
      ...(!skipAuth && this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
      ...this.normalizeHeaders(optionHeaders)
    };
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      ...requestInit,
      headers,
      ...(body === undefined ? {} : { body: isMultipart ? body : JSON.stringify(body) })
    });
    if (this.workbenchOnly && response.status === 401 && retryAfterRefresh) {
      this.invalidateSession(true);
    } else if (response.status === 401 && retryAfterRefresh && (this.mobileId || this.readRefreshToken())) {
      await this.refresh();
      return this.send(path, options, false);
    }
    const payload = await this.readJson(response);
    if (!response.ok) throw this.error(response.status, payload);
    return schema.parse(payload);
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      if (response.ok) throw new ApiError({ status: 502, code: 'ADMIN_API_INVALID_RESPONSE' });
      return undefined;
    }
  }

  private error(status: number, payload: unknown): ApiError {
    const body = payload as {
      error?: { code?: unknown; message?: unknown; requestId?: unknown };
    } | undefined;
    return new ApiError({
      status,
      code: typeof body?.error?.code === 'string' ? body.error.code : 'REQUEST_FAILED',
      ...(typeof body?.error?.requestId === 'string' ? { requestId: body.error.requestId } : {}),
      ...(typeof body?.error?.message === 'string' ? { serverMessage: body.error.message } : {})
    });
  }

  private normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
    if (!headers) return {};
    return Object.fromEntries(new Headers(headers).entries());
  }

  private readRefreshToken(): string | null {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(REFRESH_TOKEN_KEY);
  }

  private writeRefreshToken(token: string): void {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(REFRESH_TOKEN_KEY, token);
  }

  private storeAuth(auth: AdminAuthResponse): void {
    const parsed = AdminAuthResponseSchema.parse(auth);
    this.accessToken = parsed.accessToken;
    this.writeRefreshToken(parsed.refreshToken);
  }

  private clearTokens(): void {
    if (this.workbenchOnly) {
      this.accessToken = null;
      this.workbenchRestore = Promise.resolve(null);
      return;
    }
    if (this.mobileId && rememberedAccount() === this.mobileId) {
      try { localStorage.removeItem(MOBILE_HINT); } catch { /* storage disabled */ }
    }
    this.mobileId = null;
    this.accessToken = null;
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(REFRESH_TOKEN_KEY);
  }

  private invalidateSession(notify: boolean): void {
    this.sessionGeneration += 1;
    this.clearTokens();
    if (notify) this.sessionExpiredListeners.forEach((listener) => listener());
  }

  private assertCurrentGeneration(generation: number): void {
    if (generation !== this.sessionGeneration) {
      throw new ApiError({ status: 401, code: 'ADMIN_SESSION_EXPIRED' });
    }
  }

  private isSessionRejection(error: unknown): boolean {
    return error instanceof ApiError && (error.status === 401 || error.status === 403);
  }
}

export function createAdminApiClient(
  baseUrl = import.meta.env.VITE_API_BASE_URL,
  fetcher?: Fetcher
): AdminApiClient {
  return new AdminApiClient({
    ...(baseUrl ? { baseUrl } : {}),
    ...(fetcher ? { fetcher } : {})
  });
}

export const adminApi = createAdminApiClient();
