import { workbenchUrl } from '../../config/api'
import { session } from '../../services/session'
import { api } from '../../services/api'

type State = 'checking' | 'denied' | 'embedded' | 'copy' | 'error'
type Availability = { available: boolean; webViewReady: boolean; sso?: boolean }

function wechatProof() {
  return new Promise<string>((resolve, reject) => wx.login({
    timeout: 8000,
    success: result => result.code ? resolve(result.code) : reject(new Error('No login code')),
    fail: reject,
  }))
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
      const result = await api.request<Availability>({ path: '/me/workbench?entry=custom' })
      if (id !== this.requestId) return
      if (!session.getAccessToken() || result.available !== true) {
        this.setData({ state: 'denied', src: '' })
      } else if (result.webViewReady === true) {
        if (result.sso !== true) {
          if (this.data.src.includes('#wb=')) {
            this.setData({ state: 'denied', src: '' })
            return
          }
          this.setData({ state: 'embedded', src: workbenchUrl })
          return
        }
        // Preserve a live form on foreground. A new page always obtains a fresh proof.
        if (this.data.state === 'embedded' && this.data.src.startsWith(workbenchUrl + '?from=mini#wb=')) return
        const code = await wechatProof()
        if (id !== this.requestId || !session.getAccessToken()) throw new Error('Session ended')
        const { ticket } = await api.request<{ ticket: string }>({
          path: '/me/workbench/ticket', method: 'POST', data: { code }
        })
        if (id !== this.requestId) return
        if (!session.getAccessToken() || typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
          throw new Error('Invalid workbench response')
        }
        this.setData({ state: 'embedded', src: workbenchUrl + '?from=mini#wb=' + ticket })
      } else this.setData({ state: 'copy', src: '' })
    } catch {
      if (id === this.requestId) this.setData({ state: 'error', src: '' })
    } finally {
      if (id === this.requestId) this.setData({ busy: false })
    }
  },

  onWebError() {
    if (this.data.state !== 'embedded') return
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
