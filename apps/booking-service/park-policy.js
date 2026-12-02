/**
 * 预热停靠会话的硬销毁上限（纯函数，parked-session 管理器与测试共用）。
 *
 * 原则：会话必须活得比抢场循环久——取「创建时刻 + 30 分钟兜底」与
 * 「抢场截止 deadlineMs + 5 分钟」的较晚者。deadlineMs 来自预热结果
 * （edogawa booking.js getGrabDeadlineMs = OPEN_AT+30 分；12:00 开抢 → 12:30，
 * 则 11:45 创建的会话 12:35 才过期）。PR #32 起批次借用不销毁会话：会话
 * 保留到本上限供后续批次复用；到期时若恰有批次在跑，顺延到该批次结束再
 * 销毁（生命周期见 ./parked-session）。
 */
const PREPARED_TTL_MS = 30 * 60 * 1000 // 兜底下限：无 deadlineMs 时 30 分钟后过期
const PREPARED_EXPIRE_MARGIN_MS = 5 * 60 * 1000 // 有 deadlineMs 时：截止后再留 5 分钟

function preparedExpireAt(session, now = Date.now()) {
  return Math.max(now + PREPARED_TTL_MS, (session?.deadlineMs || 0) + PREPARED_EXPIRE_MARGIN_MS)
}

module.exports = { preparedExpireAt, PREPARED_TTL_MS, PREPARED_EXPIRE_MARGIN_MS }
