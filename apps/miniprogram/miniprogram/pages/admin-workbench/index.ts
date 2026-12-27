import { workbenchUrl } from '../../config/api'
import { session } from '../../services/session'
import { api } from '../../services/api'

type State = 'checking' | 'denied' | 'embedded' | 'copy' | 'error'
type Availability = { available: boolean; webViewReady: boolean }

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

  onWebError(event?: { detail?: { src?: string; httpCode?: number } }) {
    if (this.data.state !== 'embedded') return
    // CloudBase serves its interactive test-domain notice with HTTP 404.
    // Keep the web-view mounted so the visitor can review and confirm it.
    if (event?.detail?.httpCode === 404 && event.detail.src === workbenchUrl
      && workbenchUrl.endsWith('.webapps.tcloudbase.com/mobile')) return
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
