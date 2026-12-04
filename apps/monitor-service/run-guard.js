'use strict'

/**
 * /run 排队登记（PR #54）。
 *
 * 用户点 /run 时若系统忙（扫描/开抢/插入队列/预约/取消任一在执行），不立即
 * 扫描——只登记一个待执行的手动扫描，全部任务排空后由 monitor 自动开扫。
 * 全局只保留一个登记：重复 /run 不叠加（第二个请求回 duplicate，bot 把它
 * 自己的那条消息改成「已排队」文案即可，不再另建登记）。
 * 登记只存内存：monitor 重启即失效（bot 那条消息会停在「已排队」文案，
 * 用户重发 /run 即可，与其它内存态的失效模式一致）。
 * maxWaitMs 到期视为放弃：防某个任务假死时登记永远挂着、把后续每次
 * /run 都误判成 duplicate。
 */
function createDeferredRunStore({ maxWaitMs = 30 * 60 * 1000 } = {}) {
  let entry = null

  // 登记一条待执行扫描。已有登记 → 不覆盖，返回 { created: false, entry: 既有 }。
  function register(e) {
    if (entry) return { created: false, entry }
    entry = { ...e, registeredAt: Date.now() }
    return { created: true, entry }
  }

  function peek() {
    return entry
  }

  // 取出并清掉登记（开始执行/过期放弃时调用）
  function take() {
    const e = entry
    entry = null
    return e
  }

  function isExpired(now = Date.now()) {
    return !!entry && now - entry.registeredAt > maxWaitMs
  }

  return {
    register,
    peek,
    take,
    isExpired,
    get size() { return entry ? 1 : 0 }
  }
}

module.exports = { createDeferredRunStore }
