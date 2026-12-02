/**
 * 官网预约同步对账（纯函数）
 *
 * 输入：本地 bookedSlots 全部记录 + 官网预约列表映射成的记录（仅 edogawa）。
 * 输出：要新增的、要删除的、以及对账后的完整记录数组。
 *
 * 规则：
 * - 新增：官网有、本地没有（按 uid 匹配）的预约 → 补进本地。
 * - 删除：本地 platform=edogawa 且日期 >= 今天（JST）的记录，官网列表里
 *   没有了 → 视为用户已在官网取消，删除。过去的记录与其它平台的记录
 *   永远不动。
 * - 安全阀：官网列表为空但本地还有未来 edogawa 记录时，拒绝删除
 *   （suspectEmpty=true）— 空列表更可能是页面改版/解析失效，而不是
 *   用户一夜之间取消了全部预约。新增不受影响（本来也没有）。
 * - 回填：uid 两边都有的记录，本地金额字段（facilityFee/lightingFee/
 *   totalFee）为 null/缺失而官网侧有值时，补官网值。只补缺不覆盖 —
 *   本地已有非 null 值一律不动。API 预订路径不取金额（fee=null），
 *   就靠这条对账把金额补回来。
 * 调用方保证：只有官网抓取成功时才调用本函数对账并落盘；抓取失败整轮跳过。
 */
const FEE_FIELDS = ['facilityFee', 'lightingFee', 'totalFee']

function reconcileBookedSlots(localRecords, siteRecords, todayKey) {
  const locals = Array.isArray(localRecords) ? localRecords : []
  const sites = Array.isArray(siteRecords) ? siteRecords : []
  const siteUids = new Set(sites.map(r => r.uid))
  const localUids = new Set(locals.map(r => r.uid))
  const siteByUid = new Map(sites.map(r => [r.uid, r]))

  const added = sites.filter(r => !localUids.has(r.uid))

  const futureLocalEdogawa = locals.filter(
    r => r.platform === 'edogawa' && r.date >= todayKey
  )
  const suspectEmpty = sites.length === 0 && futureLocalEdogawa.length > 0

  const removed = suspectEmpty
    ? []
    : futureLocalEdogawa.filter(r => !siteUids.has(r.uid))
  const removedUids = new Set(removed.map(r => r.uid))

  const backfilled = []
  const kept = locals
    .filter(r => !removedUids.has(r.uid))
    .map(r => {
      const site = siteByUid.get(r.uid)
      if (!site) return r
      const patch = {}
      for (const f of FEE_FIELDS) {
        if (r[f] == null && site[f] != null) patch[f] = site[f]
      }
      if (!Object.keys(patch).length) return r
      const merged = { ...r, ...patch }
      backfilled.push(merged)
      return merged
    })

  const next = kept.concat(added)
  return { added, removed, next, suspectEmpty, backfilled }
}

module.exports = { reconcileBookedSlots }
