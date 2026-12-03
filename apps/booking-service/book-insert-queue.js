/**
 * 开抢进行中单条预约的插入队列（PR #51，从 booking-service/index.js 抽出，
 * 依赖注入便于单测；index.js 只做接线）。
 *
 * 背景：放号开抢（批量单会话顺序抢）进行中，用户手点一笔单条预约时，
 * 旧行为是单条自己另起一个登录——官网单点登录会把开抢的常驻会话踢下
 * 线。PR #51 起：同平台单条先进本队列（FIFO），HTTP 请求挂起等待；
 * 批量链在每个目标之间取走队头一笔，用同一个常驻会话顺手订掉，结果
 * 回给挂起的请求；批次结束还没轮到的，由 index.js 在收尾时走常规
 * 日常路径订掉。队列本身只管顺序与去重，不碰任何预约逻辑。
 *
 * 条目形态（index.js 组装）：{ key, platform, slot, enqueuedAt, settle }
 *   key = 单条的 taskKey（uid || ucode || 场馆_面_日期_时间），同 key
 *   在队期间拒绝重复入队（调用方回 Duplicate）。
 */
function createBookInsertQueue() {
  const entries = [] // FIFO：下标 0 为队头
  const byKey = new Map()

  // 入队成功返回 true；同 key 已在队返回 false（不重复入队）
  function enqueue(entry) {
    if (!entry || !entry.key) return false
    if (byKey.has(entry.key)) return false
    entries.push(entry)
    byKey.set(entry.key, entry)
    return true
  }

  function has(key) {
    return byKey.has(key)
  }

  function size() {
    return entries.length
  }

  // 取走队头一笔（没有返回 null）
  function shift() {
    const e = entries.shift() || null
    if (e) byKey.delete(e.key)
    return e
  }

  // 按 key 摘除一笔（超时兜底用：摘掉后间隙服务不会再订它，避免
  // 「已回失败又被订成」的双订）。摘到返回 true。
  function remove(key) {
    const e = byKey.get(key)
    if (!e) return false
    byKey.delete(key)
    const i = entries.indexOf(e)
    if (i >= 0) entries.splice(i, 1)
    return true
  }

  // 取走全部（批次结束收尾用），返回按 FIFO 顺序的条目数组
  function drainAll() {
    const all = entries.splice(0, entries.length)
    byKey.clear()
    return all
  }

  function keys() {
    return entries.map(e => e.key)
  }

  return { enqueue, has, size, shift, remove, drainAll, keys }
}

module.exports = { createBookInsertQueue }
