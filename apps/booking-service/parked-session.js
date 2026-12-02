/**
 * 预热停靠会话的生命周期管理（PR #32 从 booking-service/index.js 抽出，
 * 依赖注入便于单测；index.js 只做接线）。
 *
 * 生命周期（PR #32 起）：
 *   park（prepare 成功）→ 常驻 + 3 分钟保活 + 过期定时器（preparedExpireAt，
 *   见 ./park-policy：抢场截止 + 5 分钟与创建 + 30 分钟取较晚者）；
 *   批次开抢时 borrow 借用（暂停保活防与批次驱动打架，过期定时器保持武装）；
 *   批次结束 settleAfterBatch 按三分支收尾：
 *     - 会话已被适配器销毁（浏览器回退切换路径置 sessionDead）：只清登记；
 *     - 已过期（借用期间过期定时器触发并顺延，或此刻已过过期点）：立即销毁；
 *     - 其余：保留——恢复保活，等下一波批次直接复用，不再重新登录。
 *   过期定时器触发时若恰有批次在跑（isBatchRunning），不中途销毁：只置
 *   expirePending 顺延，settleAfterBatch 在批次结束时执行销毁。
 *
 * 单点登录限制：同一账号只能有一个会话，所以全程只常驻一个 entry。
 */
const { preparedExpireAt } = require('./park-policy')

const PREPARED_KEEPALIVE_MS = 3 * 60 * 1000 // 每 3 分钟刷新一次页面/轻量保活，保持会话新鲜

function createParkedSessionManager(deps = {}) {
  const log = deps.log || console.log
  const isBatchRunning = deps.isBatchRunning || (() => false)
  const keepAliveMs = deps.keepAliveMs || PREPARED_KEEPALIVE_MS
  const now = deps.now || Date.now
  const setTimeoutFn = deps.setTimeoutFn || setTimeout
  const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout
  const setIntervalFn = deps.setIntervalFn || setInterval
  const clearIntervalFn = deps.clearIntervalFn || clearInterval

  let entry = null

  function stopKeepAlive(e) {
    if (e.keepAliveTimer) { clearIntervalFn(e.keepAliveTimer); e.keepAliveTimer = null }
  }

  function stopTimers(e) {
    stopKeepAlive(e)
    if (e.expireTimer) { clearTimeoutFn(e.expireTimer); e.expireTimer = null }
  }

  function armKeepAlive(e) {
    stopKeepAlive(e)
    // 保活：刷新当前停放页（时间选择页优先，无时间页时为 Home；HTTP 形态
    // 的 page 是垫片，reload 退化为轻量 GET Home），保持会话新鲜
    e.keepAliveTimer = setIntervalFn(() => {
      e.page?.reload({ waitUntil: 'domcontentloaded' })
        .then(() => log(`[booking-service] 预热会话保活：刷新 ${e.timeUrl ? '时间选择页' : 'Home'}`))
        .catch(err => log('[booking-service] 预热会话保活失败:', err.message))
    }, keepAliveMs)
  }

  function destroy(e) {
    stopTimers(e)
    if (entry === e) entry = null
    e.browser?.close().catch(() => {})
  }

  function onExpire(e) {
    if (entry !== e) return
    if (isBatchRunning()) {
      // 过期点恰有批次在跑：不许中途销毁，标记顺延到批次结束（settle 销毁）
      e.expirePending = true
      log('[booking-service] 预热会话已到过期点，批次运行中，顺延到批次结束销毁')
      return
    }
    log('[booking-service] 预热会话过期，关闭')
    destroy(e)
  }

  // 常驻一个新会话（prepare 成功后调用）。返回内部 entry（适配器拿到的
  // 就是这个对象，其 sessionDead 等标记与 manager 共享）。
  function park(session) {
    if (entry) destroy(entry) // 防御：正常流程 prepare 前已确认无常驻会话
    const e = {
      ...session,
      expireAt: 0,
      expirePending: false,
      batchesServed: 0,
      keepAliveTimer: null,
      expireTimer: null
    }
    // 硬销毁上限必须晚于抢场循环截止（deadlineMs = OPEN_AT+30 分）：计算见
    // ./park-policy 的 preparedExpireAt
    e.expireAt = preparedExpireAt(e, now())
    armKeepAlive(e)
    e.expireTimer = setTimeoutFn(() => onExpire(e), Math.max(e.expireAt - now(), 0))
    entry = e
    log(`[booking-service] 预热单会话已常驻 ${e.timeUrl ? `时间选择页（${e.parkedTarget?.place} ${e.parkedTarget?.date}）` : 'Home'}（保活 3 分钟，${new Date(e.expireAt).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST 过期）`)
    return e
  }

  function current() {
    return entry
  }

  // 批次开抢借用会话：暂停保活（批次会驱动页面/会话），过期定时器保持
  // 武装（到期在跑只顺延，见 onExpire）。无常驻会话返回 null。
  function borrow() {
    if (!entry) return null
    stopKeepAlive(entry)
    return entry
  }

  // 批次结束收尾（成功/失败/异常都必须调用一次）。返回 kept|expired|dead|gone。
  function settleAfterBatch(e) {
    if (!e || entry !== e) return 'gone'
    if (e.sessionDead) {
      // 浏览器回退切换路径已按旧逻辑销毁会话（适配器关浏览器并置
      // sessionDead）：这里只清登记与定时器，不重复关
      stopTimers(e)
      entry = null
      return 'dead'
    }
    if (e.expirePending || now() >= e.expireAt) {
      // 借用期间到过过期点（顺延）或此刻已过期：批次结束立即销毁
      log('[booking-service] 预热会话过期（批次结束后销毁）')
      destroy(e)
      return 'expired'
    }
    e.batchesServed += 1
    armKeepAlive(e)
    const hhmm = new Date(e.expireAt).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false, hour: '2-digit', minute: '2-digit' })
    log(`[放号] 预热会话 保留至${hhmm}`)
    return 'kept'
  }

  // prepare 幂等判定：有未过期常驻会话 → 返回它（复用，不重新登录）；
  // 已过期且空闲 → 先销毁再返回 null（调用方照常新建）；
  // 已过期但批次在跑 → 返回它（单点登录，不能在批次中途换会话）。
  function reuseCandidate() {
    if (!entry) return null
    if (now() < entry.expireAt) return entry
    if (isBatchRunning()) return entry
    log('[booking-service] 预热会话已过期，销毁后重新预热')
    destroy(entry)
    return null
  }

  // 立即销毁当前常驻会话（平台被禁用等异常收尾用）
  function destroyCurrent() {
    if (entry) destroy(entry)
  }

  return { park, current, borrow, settleAfterBatch, reuseCandidate, destroyCurrent }
}

module.exports = { createParkedSessionManager, PREPARED_KEEPALIVE_MS }
