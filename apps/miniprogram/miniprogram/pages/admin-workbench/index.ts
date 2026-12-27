import { workbenchUrl } from '../../config/api'
import { session } from '../../services/session'
import { api } from '../../services/api'

type State = 'checking' | 'denied' | 'embedded' | 'copy' | 'error'
type Availability = { available: boolean; webViewReady: boolean }
type WebError = { src?: string; httpCode?: string | number; errMsg?: string }

function mayBeTrialNotice(detail: WebError): boolean {
  // CloudBase renders an interactive confirmation with HTTP 404. The phone
  // callback can contain just src, even when the simulator supplies httpCode.
  const path = (detail.src || workbenchUrl).split(/[?#]/, 1)[0]?.replace(/\/$/, '')
  if (path !== workbenchUrl || !workbenchUrl.endsWith('.webapps.tcloudbase.com/mobile')) return false
  const message = detail.errMsg ?? ''
  const status = Number(detail.httpCode) || Number(message.match(/\b[45]\d{2}\b/)?.[0])
  if (status >= 400) return status === 404
  return !/net::ERR_|timed?\s*out|offline|disconnected|网络连接失败|超时/i.test(message)
}

Page({
  data: { state: 'checking' as State, src: '', busy: false },
  requestId: 0,

  onShow() {
    void this.checkAccess()
  },

  onUnload() {
    this.requestId++
  },

  async checkAccess() {
    if (this.data.busy) return
    const id = ++this.requestId
    if (!workbenchUrl || !session.getAccessToken()) {
      this.setData({ state: 'denied', src: '', busy: false })
      return
    }
    // Do not remount a live form when returning from the background.
    this.setData({ busy: true })
    try {
      const result = await api.request<Availability>({ path: '/me/workbench' })
      if (id !== this.requestId) return
      if (!session.getAccessToken() || result.available !== true) {
        this.setData({ state: 'denied', src: '' })
      } else if (result.webViewReady === true) {
        this.setData({ state: 'embedded', src: workbenchUrl })
      } else this.setData({ state: 'copy', src: '' })
    } catch {
      if (id === this.requestId) this.setData({ state: 'error', src: '' })
    } finally {
      if (id === this.requestId) this.setData({ busy: false })
    }
  },

  onWebError(event?: { detail?: WebError }) {
    if (this.data.state !== 'embedded') return
    if (this.data.src === workbenchUrl && event?.detail && mayBeTrialNotice(event.detail)) return
    this.setData({ state: 'copy', src: '' })
  },

  copyLink() {
    if (this.data.busy || this.data.state !== 'copy' || !session.getAccessToken() || !workbenchUrl) return
    wx.setClipboardData({
      data: workbenchUrl,
      fail: () => wx.showToast({ title: '复制失败，请重试', icon: 'none' }),
    })
  },

  goBack() {
    wx.switchTab({ url: '/pages/profile/index' })
  },
})
