// 通知 booking-service 热重拉配置
//
// booking-service 只在启动时从 monitor 拉一次配置，monitor 侧 POST /api/config/set
// 改完配置后它不会自己知道（2026-12-02 Variant C 模拟实测暴露）。/set 成功后由
// monitor 顺手调一次 booking 的 POST /api/config/reload。
// 尽力而为：本函数永不抛错，返回 { success, message? }，由调用方决定记日志的级别；
// 通知失败不影响 /set 本身的结果。
const http = require('http')

function notifyBookingConfigReload(bookingHost, { timeoutMs = 10000 } = {}) {
  return new Promise(resolve => {
    let req
    try {
      req = http.request(`${bookingHost}/api/config/reload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: timeoutMs
      }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => {
          try {
            const r = JSON.parse(data)
            if (r.success) resolve({ success: true })
            else resolve({ success: false, message: r.message || `HTTP ${res.statusCode}` })
          } catch {
            resolve({ success: false, message: `响应解析失败（HTTP ${res.statusCode}）` })
          }
        })
      })
    } catch (e) {
      resolve({ success: false, message: e.message })
      return
    }
    req.on('timeout', () => { req.destroy(new Error(`通知 booking 重拉配置超时（${timeoutMs}ms）`)) })
    req.on('error', e => resolve({ success: false, message: e.message }))
    req.end()
  })
}

module.exports = { notifyBookingConfigReload }
