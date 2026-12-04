/**
 * polling_error 汇总 logger（PR #54，复盘 C2）
 *
 * 同类错误在窗口内只打一行，重复只计数；窗口过期后再次出现时先补一行
 * 汇总（重复了多少次），再按首次出现打行并重置窗口。无定时器、无外部
 * 依赖，时间靠每次调用时惰性判断，now 可注入便于测试。
 */
function createPollingErrorLogger({ windowMs = 60000, log, now } = {}) {
  const logFn = typeof log === 'function' ? log : console.error
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const windowSec = Math.round(windowMs / 1000)
  const seen = new Map()

  function summaryLine(sig, count) {
    return `[telegram-bot] polling_error: 同类错误 ${windowSec}s 内重复 ${count} 次：${sig}`
  }

  function handler(err) {
    const sig = `${err?.code || 'ETELEGRAM'}: ${String(err?.message || err).slice(0, 120)}`
    const t = nowFn()
    const entry = seen.get(sig)
    if (!entry || t - entry.windowStart >= windowMs) {
      if (entry && entry.count > 1) {
        logFn(summaryLine(sig, entry.count))
      }
      logFn(`[telegram-bot] polling_error: ${sig}`)
      seen.set(sig, { count: 1, windowStart: t })
      return
    }
    entry.count += 1
  }

  // 收尾/测试用：把尚未汇总的重复计数补一行汇总后清空
  handler.flush = function flush() {
    for (const [sig, entry] of seen) {
      if (entry.count > 1) {
        logFn(summaryLine(sig, entry.count))
      }
    }
    seen.clear()
  }

  return handler
}

module.exports = { createPollingErrorLogger }
