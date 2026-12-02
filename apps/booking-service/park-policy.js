/**
 * 预热停靠会话的硬销毁上限（纯函数，parkSession 与测试共用）。
 *
 * 原则：会话必须活得比抢场循环久——取「创建时刻 + 30 分钟兜底」与
 * 「抢场截止 deadlineMs + 5 分钟」的较晚者。deadlineMs 来自预热结果
 * （edogawa booking.js getGrabDeadlineMs = OPEN_AT+30 分；12:00 开抢 → 12:30，
 * 则 11:45 创建的会话 12:35 才过期）。抢场开始时 takeParkedSession 会清掉
 * 过期定时器，循环结束后由抢场路径关浏览器，本上限只管「没被取走」的会话。
 */
const PREPARED_TTL_MS = 30 * 60 * 1000 // 兜底下限：无 deadlineMs 时 30 分钟后过期
const PREPARED_EXPIRE_MARGIN_MS = 5 * 60 * 1000 // 有 deadlineMs 时：截止后再留 5 分钟

function preparedExpireAt(session, now = Date.now()) {
  return Math.max(now + PREPARED_TTL_MS, (session?.deadlineMs || 0) + PREPARED_EXPIRE_MARGIN_MS)
}

module.exports = { preparedExpireAt, PREPARED_TTL_MS, PREPARED_EXPIRE_MARGIN_MS }
