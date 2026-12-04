'use strict'

/**
 * 扫描联动同步（PR #56，C 变体）。
 *
 * 江户川扫描 diff 发现空位消失时，消失可能意味着有人刚在官网订走（或官网
 * 侧有订/改/取消变更）——官网预约同步（booking-service 的 site-sync）常规
 * 30 分钟才对账一次，官网侧变更最坏 30–60 分钟才落盘到 bot。这里在消失
 * 信号出现时联动 POST booking 的 /api/booked/sync，提前对账一次。
 *
 * 护栏：
 * - 节流：两次触发最小间隔 10 分钟，且滚动 1 小时内最多 3 次（同步一轮要
 *   开浏览器登录官网抓列表，成本不低）。被节流的信号直接丢弃、不排队——
 *   等下一次信号或常规 30 分钟同步轮即可，不会漏掉最终一致性；
 * - 放号保护窗（放号日 JST 11:00–12:20，与 booking 侧 inSyncReleaseBlock
 *   同口径）内不触发：sync 在窗内本就会跳过，联动侧也不排队补发；
 * - 请求永不抛错：booking 占用时 sync 返回 success:false（占用跳过），
 *   原样带回 message 记一行日志，不绕过它的占用规则、不重试。
 * 消失口径由调用方保证：hole 区域（PR #54）已沿用上轮数据、不进 removed，
 * 天然不会误触发；本模块只认「removed 条数 > 0」这一个信号。
 */
const http = require('http')
const { normalizeReleaseReminder, jstParts } = require('@tennis-bot/utils')

const LINKED_SYNC_MIN_INTERVAL_MS = 10 * 60 * 1000
const LINKED_SYNC_MAX_PER_HOUR = 3
const LINKED_SYNC_WINDOW_MS = 60 * 60 * 1000

// 放号保护窗：放号日（JST 日期 == RELEASE_REMINDER.DAY）11:00 ≤ 当前 < 12:20。
// 与 booking-service 的 inSyncReleaseBlock 逐字同口径，改一处须同步另一处。
function isLinkedSyncBlocked(cfg, now = Date.now()) {
  const r = normalizeReleaseReminder(cfg)
  if (!r) return false
  const p = jstParts(now)
  if (p.d !== r.day) return false
  const cur = p.h * 60 + p.mi
  return cur >= 11 * 60 && cur < 12 * 60 + 20
}

function createLinkedSyncGate({
  minIntervalMs = LINKED_SYNC_MIN_INTERVAL_MS,
  maxPerHour = LINKED_SYNC_MAX_PER_HOUR,
  windowMs = LINKED_SYNC_WINDOW_MS
} = {}) {
  const fires = [] // 已触发时刻（升序，含请求失败的——保守占额，防重试风暴）
  // 允许触发则记账并返回 true；被节流返回 false（不记账）。
  function tryAcquire(now = Date.now()) {
    while (fires.length && now - fires[0] >= windowMs) fires.shift()
    if (fires.length >= maxPerHour) return false
    const last = fires[fires.length - 1]
    if (last != null && now - last < minIntervalMs) return false
    fires.push(now)
    return true
  }
  return { tryAcquire }
}

// POST booking /api/booked/sync。永不抛错：
// 成功 → { success: true, siteCount, added, removed, backfilled }（条数）
// 未执行/失败 → { success: false, message }（含占用跳过、保护窗跳过的原文）
function requestLinkedSync(bookingHost, { timeoutMs = 120000 } = {}) {
  return new Promise(resolve => {
    let req
    try {
      req = http.request(`${bookingHost}/api/booked/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: timeoutMs
      }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => {
          try {
            const r = JSON.parse(data)
            if (r.success) {
              resolve({
                success: true,
                siteCount: r.siteCount,
                added: Array.isArray(r.added) ? r.added.length : 0,
                removed: Array.isArray(r.removed) ? r.removed.length : 0,
                backfilled: Array.isArray(r.backfilled) ? r.backfilled.length : 0
              })
            } else {
              resolve({ success: false, message: r.message || `HTTP ${res.statusCode}` })
            }
          } catch {
            resolve({ success: false, message: `响应解析失败（HTTP ${res.statusCode}）` })
          }
        })
      })
    } catch (e) {
      resolve({ success: false, message: e.message })
      return
    }
    req.on('timeout', () => { req.destroy(new Error(`联动同步请求超时（${timeoutMs}ms）`)) })
    req.on('error', e => resolve({ success: false, message: e.message }))
    req.end()
  })
}

module.exports = {
  isLinkedSyncBlocked,
  createLinkedSyncGate,
  requestLinkedSync,
  LINKED_SYNC_MIN_INTERVAL_MS,
  LINKED_SYNC_MAX_PER_HOUR
}
