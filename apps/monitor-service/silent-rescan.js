'use strict'

/**
 * 订后静默重扫登记（PR #55）。
 *
 * 预约成功后需要刷一次全量数据（基线/当前空位/候选池/指定名单同步），但
 * 不该再把全量场次推给用户（2026-12-04 用户订两单被全量重推两次）。静默
 * 重扫 = scanPlatform 的 silent 模式：只更新数据、零推送。
 *
 * 合并语义（短时多次预约只跑有限次）：
 * - 触发时平台空闲 → 立即执行（request 返回 'run'）；
 * - 平台忙（扫描/自动预约/放号扫描进行中）→ 只排一个（'queued'）；已有
 *   排队时后续触发一律合并（'merged'），不叠加；
 * - 静默重扫执行期间再来触发 → 同样排一个，当前这次结束后补跑一次
 *   （takeQueued 取走即清），不会无限连环。
 * 状态只存内存：monitor 重启即失效——最坏是少刷一次，下一轮常规扫描
 * 自然接管，与其它内存态的失效模式一致。
 */
function createSilentRescanTracker() {
  const queued = new Set()

  // busy=平台当前有任务在跑。返回 'run' | 'queued' | 'merged'。
  function request(platform, busy) {
    if (!busy) return 'run'
    if (queued.has(platform)) return 'merged'
    queued.add(platform)
    return 'queued'
  }

  // 任务结束时调用：有排队则取走（返回 true，调用方立即补跑一次静默重扫）
  function takeQueued(platform) {
    if (!queued.has(platform)) return false
    queued.delete(platform)
    return true
  }

  function isQueued(platform) {
    return queued.has(platform)
  }

  return { request, takeQueued, isQueued }
}

module.exports = { createSilentRescanTracker }
