/**
 * 预约展示合并（PR #57）——呈现与官网存储解耦，只改 telegram-bot 的
 * 展示/操作层，存储层 bookedSlots.json 与官网同步（PR #14 reconcile）
 * 一律不动。
 *
 * 背景：江户川拼接场次（如 08–09 点 J 面 + 09–10 点 D 面）是 bot 一次
 * 申请订成的，落盘时是一条合并记录（court="JD面"、courts="JD"、
 * time=08:00-10:00）；但官网按单场地存成两条，同步对账后本地也变成
 * 两条 1 小时记录，预约记录里被拆成两行，与用户预订时看到的形态不符。
 *
 * 本模块把江户川记录在展示层重新合并：同日 + 同场馆 + 时间首尾相接
 * （前一条 end == 后一条 start）的多条记录合并为一条「展示记录」，
 * 标签口径与 bot 原始 slot 完全一致（court/courts 由 core 的
 * courtSeq/combinedCourtName 按原始规则重建）。展示记录带 _members
 * （底层记录数组）与 _groupCount，操作层（取消/提醒开关/关提醒）据此
 * 对组内每条底层记录逐条执行既有接口，官网分几条与用户无关。
 *
 * 已知取舍（用户知情）：官网/手动分开订的相邻同场馆场次也会被合并
 * 呈现——这是展示口径，底层记录与取消仍逐条精确处理。
 * 市川记录不合并（市川没有拼接预订，记录本身就是单场地整段）。
 */
const { courtSeq, combinedCourtName } = require('@tennis-bot/core')
const { slotToken, toMinutes } = require('@tennis-bot/utils')

// 记录时间窗（分钟 + 原文起止串）；time 形如 "08:00-09:00"，解析不出返回 null
function recordWindow(record) {
  const m = String(record?.time || '').match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/)
  if (!m) return null
  const start = toMinutes(m[1])
  const end = toMinutes(m[2])
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  return { start, end, startText: m[1], endText: m[2] }
}

// 费用合计：任一成员缺失该费用则整体记 null（不展示半截合计，避免误导）
function sumFee(members, key) {
  if (!members.every(m => m[key] != null && Number.isFinite(Number(m[key])))) return null
  return members.reduce((a, m) => a + Number(m[key]), 0)
}

// 多条相接记录 → 一条展示记录：身份字段（uid/ucode/date/place/platform/
// dateDisplay 等）取首条；court/courts/time/duration/费用/提醒按合并重算。
function buildMergedRecord(members) {
  const first = members[0]
  const last = members[members.length - 1]
  const w0 = recordWindow(first)
  const w1 = recordWindow(last)
  const run = members.map(m => {
    const w = recordWindow(m)
    return { court: m.court, duration: w.end - w.start }
  })
  const courts = courtSeq(run)
  return {
    ...first,
    court: combinedCourtName(run, courts),
    courts,
    time: `${w0.startText}-${w1.endText}`,
    duration: run.reduce((a, r) => a + r.duration, 0),
    facilityFee: sumFee(members, 'facilityFee'),
    lightingFee: sumFee(members, 'lightingFee'),
    totalFee: sumFee(members, 'totalFee'),
    reminderEnabled: members.every(m => m.reminderEnabled !== false),
    _members: members,
    _groupCount: members.length
  }
}

// 展示记录的底层成员（单条展示记录即其自身）
function displayMembers(displayRecord) {
  return displayRecord?._members || [displayRecord]
}

// 预约记录列表 → 展示记录列表（按日期+开始时间排序，与 /schedule 口径一致）。
// 只有江户川记录参与合并判定；其余记录原样透传（保持对象identity，单条
// 路径的行为与合并前逐字一致）。
function mergeBookedForDisplay(slots) {
  if (!Array.isArray(slots)) return []
  const decorated = []
  const groups = new Map()
  slots.forEach((s, idx) => {
    const w = s ? recordWindow(s) : null
    if (s && s.platform === 'edogawa' && w) {
      const key = `${s.date}|${s.place}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ s, idx, w })
    } else {
      decorated.push({ record: s, idx, date: s?.date || '', startMin: w ? w.start : null })
    }
  })
  for (const list of groups.values()) {
    const sorted = list.slice().sort((a, b) => a.w.start - b.w.start || a.idx - b.idx)
    let run = [sorted[0]]
    const flush = () => {
      const members = run.map(r => r.s)
      decorated.push({
        record: members.length === 1 ? members[0] : buildMergedRecord(members),
        idx: run[0].idx,
        date: members[0].date,
        startMin: run[0].w.start
      })
      run = []
    }
    for (let i = 1; i < sorted.length; i++) {
      if (run[run.length - 1].w.end === sorted[i].w.start) run.push(sorted[i])
      else { flush(); run = [sorted[i]] }
    }
    flush()
  }
  decorated.sort((a, b) => {
    const da = String(a.date || '')
    const db = String(b.date || '')
    if (da !== db) return da < db ? -1 : 1
    if (a.startMin != null && b.startMin != null && a.startMin !== b.startMin) return a.startMin - b.startMin
    if (a.startMin != null && b.startMin == null) return -1
    if (a.startMin == null && b.startMin != null) return 1
    return a.idx - b.idx
  })
  return decorated.map(d => d.record)
}

// 按按钮 token 在展示记录里定位：命中展示记录自身或任一底层成员即算中
// （合并行的按钮挂首条 token；成员 token 命中用于旧消息/其它视图的按钮）。
function findDisplayByToken(displayRecords, token) {
  if (!Array.isArray(displayRecords) || !token) return null
  return displayRecords.find(d => {
    if (slotToken(d.ucode || d.uid) === token) return true
    return displayMembers(d).some(m => slotToken(m.ucode || m.uid) === token)
  }) || null
}

module.exports = {
  recordWindow,
  buildMergedRecord,
  displayMembers,
  mergeBookedForDisplay,
  findDisplayByToken
}
