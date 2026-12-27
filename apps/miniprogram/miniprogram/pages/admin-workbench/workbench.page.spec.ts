import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolveWorkbenchUrl, workbenchUrl } from '../../config/api'
import { api } from '../../services/api'
import { session } from '../../services/session'

type PageDef = {
  data: { state: string; src: string; busy: boolean }
  requestId: number
  setData(update: Record<string, unknown>): void
  checkAccess(): Promise<void>
  onWebError(event?: { detail: { src?: string; httpCode?: number | string; errMsg?: string } }): void
  copyLink(): void
  onUnload(): void
}
let definition: PageDef
let instance: PageDef
beforeAll(async () => {
  vi.stubGlobal('Page', (page: PageDef) => { definition = page })
  vi.stubGlobal('wx', { setClipboardData: vi.fn(), login: vi.fn(({ success }) => success({ code: 'wx-proof' })) })
  await import('./index')
})
beforeEach(() => {
  instance = { ...definition, data: { ...definition.data }, setData(data) { Object.assign(this.data, data) } }
  vi.spyOn(session, 'getAccessToken').mockReturnValue('example')
})
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

it('limits the entry to development and trial, with a fixed URL independent of page parameters', () => {
  expect(resolveWorkbenchUrl('release')).toBe('')
  expect(resolveWorkbenchUrl('trial')).toBe('https://admin-dev.aixiaoxuan.top/mobile')
  expect(resolveWorkbenchUrl('develop')).toBe(resolveWorkbenchUrl('trial'))
  const profile = readFileSync('miniprogram/pages/profile/index.wxml','utf8')
  expect(profile.indexOf('class="workbench-entry"')).toBeGreaterThan(profile.indexOf('class="action-center-entry"'))
  expect(profile.indexOf('class="workbench-entry"')).toBeLessThan(profile.indexOf('class="quick-actions"'))
  expect(profile).toContain('wx:if="{{canOpenWorkbench}}"')
})

it('requires a fresh server decision and clears a previously mounted web view after revocation', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce({ available: true, webViewReady: true })
    .mockResolvedValueOnce({ available: false, webViewReady: true })
  await instance.checkAccess()
  expect(request).toHaveBeenCalledWith({ path: '/me/workbench?entry=custom' })
  expect(instance.data).toEqual({ state: 'embedded', src: workbenchUrl, busy: false })
  await instance.checkAccess()
  expect(instance.data).toMatchObject({ state: 'denied', src: '' })
  instance.copyLink()
  expect(wx.setClipboardData).not.toHaveBeenCalled()
})

it('offers a token-free copied URL only after eligibility was checked', async () => {
  vi.spyOn(api, 'request').mockResolvedValueOnce({ available: true, webViewReady: false })
    .mockResolvedValueOnce({ available: true, webViewReady: true })
  await instance.checkAccess()
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
  expect(wx.setClipboardData).not.toHaveBeenCalled()
  instance.copyLink()
  expect(wx.setClipboardData).toHaveBeenCalledWith(expect.objectContaining({ data: workbenchUrl }))
  await instance.checkAccess()
  instance.onWebError()
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
})

it.each([
  { src: workbenchUrl, httpCode: 404 },
  { src: workbenchUrl, httpCode: 503 },
  { src: workbenchUrl + '/missing', httpCode: 404 },
  { src: workbenchUrl },
  { src: workbenchUrl, httpCode: '404' },
  { httpCode: 404 },
  { src: workbenchUrl + '?from=wx#top', httpCode: 0 },
  { src: workbenchUrl, errMsg: 'HTTP/1.1 404 Not Found' },
])('offers recovery for real errors on the custom domain when the phone reports %o', async (detail) => {
  vi.spyOn(api, 'request').mockResolvedValue({ available: true, webViewReady: true })
  await instance.checkAccess()
  instance.onWebError({ detail })
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
  expect(wx.setClipboardData).not.toHaveBeenCalled()
})

it('offers recovery on a network failure and checks access again before retrying', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce({ available: true, webViewReady: true })
    .mockResolvedValueOnce({ available: false, webViewReady: true })
  await instance.checkAccess()
  instance.onWebError({ detail: { src: workbenchUrl, errMsg: 'net::ERR_INTERNET_DISCONNECTED' } })
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
  await instance.checkAccess()
  expect(request).toHaveBeenCalledTimes(2)
  expect(instance.data).toMatchObject({ state: 'denied', src: '' })
})

it('does not show a protected URL to logged out users or after network failures', async () => {
  const request = vi.spyOn(api, 'request').mockRejectedValue(new Error('offline'))
  await instance.checkAccess()
  expect(instance.data.state).toBe('error')
  vi.mocked(session.getAccessToken).mockReturnValue(undefined)
  await instance.checkAccess()
  expect(instance.data.state).toBe('denied')
  expect(request).toHaveBeenCalledTimes(1)
  instance.copyLink()
  expect(wx.setClipboardData).not.toHaveBeenCalled()
})

it('exchanges a fresh wx.login proof only for opted-in users and never copies the ticket', async () => {
  const ready = { available: true, webViewReady: true, sso: true }
  const ticket = 'a'.repeat(43)
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({ ticket }).mockResolvedValueOnce(ready)
  await instance.checkAccess()
  expect(request).toHaveBeenNthCalledWith(2, { path: '/me/workbench/ticket', method: 'POST', data: { code: 'wx-proof' } })
  expect(instance.data.src).toBe(workbenchUrl + '?from=mini#wb=' + ticket)
  await instance.checkAccess()
  expect(wx.login).toHaveBeenCalledTimes(1)
  expect(instance.data.src).toBe(workbenchUrl + '?from=mini#wb=' + ticket)
  instance.onWebError()
  instance.copyLink()
  expect(wx.setClipboardData).toHaveBeenCalledWith(expect.objectContaining({ data: workbenchUrl }))
})

it('fails closed on a malformed ticket and never opens a cached administrator session', async () => {
  vi.spyOn(api, 'request').mockResolvedValueOnce({ available: true, webViewReady: true, sso: true })
    .mockResolvedValueOnce({ ticket: 'wrong#redirect' })
  await instance.checkAccess()
  expect(instance.data).toEqual({ state: 'error', src: '', busy: false })
})
