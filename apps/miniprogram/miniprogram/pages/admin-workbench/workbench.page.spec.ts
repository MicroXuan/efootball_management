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
  vi.stubGlobal('wx', { setClipboardData: vi.fn() })
  await import('./index')
})
beforeEach(() => {
  instance = { ...definition, data: { ...definition.data }, setData(data) { Object.assign(this.data, data) } }
  vi.spyOn(session, 'getAccessToken').mockReturnValue('example')
})
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

it('limits the entry to development and trial, with a fixed URL independent of page parameters', () => {
  expect(resolveWorkbenchUrl('release')).toBe('')
  expect(resolveWorkbenchUrl('trial')).toMatch(/^https:\/\/efm-admin-dev-[\w-]+\.webapps\.tcloudbase\.com\/mobile$/)
  const profile = readFileSync('miniprogram/pages/profile/index.wxml','utf8')
  expect(profile.indexOf('class="workbench-entry"')).toBeGreaterThan(profile.indexOf('class="action-center-entry"'))
  expect(profile.indexOf('class="workbench-entry"')).toBeLessThan(profile.indexOf('class="quick-actions"'))
  expect(profile).toContain('wx:if="{{canOpenWorkbench}}"')
})

it('requires a fresh server decision and clears a previously mounted web view after revocation', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce({ available: true, webViewReady: true })
    .mockResolvedValueOnce({ available: false, webViewReady: true })
  await instance.checkAccess()
  expect(request).toHaveBeenCalledWith({ path: '/me/workbench' })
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

it('leaves the CloudBase test-domain confirmation visible only for the exact workbench navigation', async () => {
  vi.spyOn(api, 'request').mockResolvedValue({ available: true, webViewReady: true })
  await instance.checkAccess()
  instance.onWebError({ detail: { src: workbenchUrl, httpCode: 404 } })
  expect(instance.data).toMatchObject({ state: 'embedded', src: workbenchUrl })
  instance.onWebError({ detail: { src: workbenchUrl, httpCode: 503 } })
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
  await instance.checkAccess()
  instance.onWebError({ detail: { src: workbenchUrl + '/missing', httpCode: 404 } })
  expect(instance.data).toMatchObject({ state: 'copy', src: '' })
})

it.each([
  { src: workbenchUrl },
  { src: workbenchUrl, httpCode: '404' },
  { httpCode: 404 },
  { src: workbenchUrl + '?from=wx#top', httpCode: 0 },
  { src: workbenchUrl, errMsg: 'HTTP/1.1 404 Not Found' },
])('keeps the test-domain notice mounted when the phone reports %o', async (detail) => {
  vi.spyOn(api, 'request').mockResolvedValue({ available: true, webViewReady: true })
  await instance.checkAccess()
  instance.onWebError({ detail })
  expect(instance.data).toMatchObject({ state: 'embedded', src: workbenchUrl })
  instance.copyLink()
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
