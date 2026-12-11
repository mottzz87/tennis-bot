/**
 * 放号「指定抢单」名单存储 + 候选池纯函数（PR #34）
 *
 * 规矩（用户 2026-12-03 拍板）：放号日开抢只抢事先指定的场次；指定为空 → 不开抢
 * （自动挑选不再兜底，只作候选池展示参考）。
 *
 * 存储（monitor 的 DATA_DIR 下两个文件，同步 JSON，与 FileStorage 同风格）：
 * - release-targets.json：{ month, targets: [entry], pool | null }
 *   pool = { month, generatedAt, slots, pickedUcodes, monthSeen,
 *            slices: { weekend: { refreshedAt, slots }, weekday: { refreshedAt, slots } } }
 *   （PR #40 分片：周末/祝日片与工作日晚场片各带刷新时间；slots/generatedAt 为派生兼容字段）
 *   entry = slot 身份字段白名单 + addedAt。按放号月（YYYY-MM）标记，跨月自动失效：
 *   首次以新月份访问时，上月残留名单整批移入存档（原因=窗口结束自动归档、结果=未执行）。
 * - release-targets-archive.json：{ [month]: [archivedEntry] }
 *   archivedEntry = slot 身份字段 + removedAt + reason（+ result，开抢出名单/窗口结束归档时带）。
 *   移除一律入档不丢弃：单条移除=手动移除、手动清空=手动清空、窗口结束=窗口结束自动归档、
 *   开抢终局（订成/被抢走/复核剔除）=开抢结果出名单、窗口前被订走=同步清理出名单。
 *
 * 名单语义（PR #50）：名单 = 「还没到手的待抢清单」。开抢出现终局即立刻出名单：
 * 抢成→已订成、被别人抢走（业务终态）→已被抢走、开抢前复核剔除→被 11:00 复核剔除；
 * 技术失败保留在名单，窗口结束归档时标 失败、从未轮到的标 未执行。
 * 窗口结束归档只处理名单里剩下的条目，不会重复归档已出名单的条目。
 *
 * 窗口前同步清理（PR #52）：窗口前（含放号日上午）指定条目被别人先订走时，
 * 随每轮成功扫描同步出名单——连续两轮「覆盖且缺席」才移除（judgeDesignatedSync
 * + DesignatedAbsenceTracker），存档原因=同步清理出名单、结果=已被预订（窗口前），
 * 不发 Telegram 通知（用户只看名单/池子最终状态）；移除后不自动恢复指定。
 * 开抢复核剔除仍是最后兜底。
 *
 * 开抢结果标签：已订成 / 已被抢走 / 失败 / 被 11:00 复核剔除 / 未执行。
 */
const fs = require('fs')
const path = require('path')
const core = require('@tennis-bot/core')
const { isWeekendOrHoliday, parseSlotDayKey, slotToken } = require('@tennis-bot/utils')

const REASON_MANUAL_REMOVE = '手动移除'
const REASON_MANUAL_CLEAR = '手动清空'
const REASON_WINDOW_END = '窗口结束自动归档'
const REASON_GRAB_OUTCOME = '开抢结果出名单'
const REASON_SYNC_REMOVE = '同步清理出名单'

const RESULT_BOOKED = '已订成'
const RESULT_TAKEN = '已被抢走'
const RESULT_FAILED = '失败'
const RESULT_REVIEW_DROPPED = '被 11:00 复核剔除'
const RESULT_NOT_EXECUTED = '未执行'
// 窗口前同步清理专用标签（PR #52）：与开抢的「已被抢走」区分，且不计入
// grabProgress（grabProgress 只数开抢终局三标签，本标签天然不在其口径内）
const RESULT_TAKEN_PRE_WINDOW = '已被预订（窗口前）'
// 替补逻辑（2026-12-11 用户定）：名单可带替补（priority>0 排在主目标之后），
// 开抢成功数达到上限（successCap）即停，未轮到的替补归档标 抢满未尝试，
// 不算失败、不进尾部重试。
const RESULT_SKIPPED_CAP = '抢满未尝试'

// slot 身份字段白名单（存盘只留这些，保证同一 slot 在各路径下标识一致）
const SLOT_FIELDS = ['platform', 'place', 'court', 'courts', 'date', 'time', 'start', 'end', 'dateDisplay', 'uid', 'ucode', 'priority']

function pickSlotFields(slot) {
  const out = {}
  if (!slot || typeof slot !== 'object') return out
  for (const k of SLOT_FIELDS) {
    if (slot[k] != null) out[k] = slot[k]
  }
  if (!out.uid && out.place && out.date && out.time) {
    out.uid = `${out.place}_${out.court || ''}_${out.date}_${out.time}`
  }
  return out
}

/**
 * 放号候选池：放号月内、落在「合格天」的全部空位。
 * 合格天口径与 selectReleaseTargets 一致：周末/祝日，或当天有覆盖 19:00 的时段
 * （按天判定——合格天里的上午档也在池内，与 autoPickTargets 的输入口径对齐）。
 */
function buildCandidatePool(slots, releaseMonth) {
  const cands = (slots || []).filter(d => String(d.date || '').startsWith(releaseMonth))
  const goodDays = new Set()
  for (const d of cands) {
    if (isWeekendOrHoliday(d) || core.slotCoversHour(d, 19 * 60)) {
      const dk = parseSlotDayKey(d)
      if (dk) goodDays.add(dk)
    }
  }
  return cands.filter(d => goodDays.has(parseSlotDayKey(d)))
}

// 指定名单开抢顺序：priority（主目标 0/缺省 < 替补 1）→ 日期 → 时间 → 场馆 → 面
// （替补逻辑 2026-12-11：替补必须排在全部主目标之后，不能按日期插进主目标中间）
function sortDesignatedTargets(list) {
  return (list || []).slice().sort((a, b) => {
    const pa = Number(a.priority) || 0
    const pb = Number(b.priority) || 0
    if (pa !== pb) return pa - pb
    const ka = `${a.date || ''} ${a.start || a.time || ''} ${a.place || ''} ${a.court || ''}`
    const kb = `${b.date || ''} ${b.start || b.time || ''} ${b.place || ''} ${b.court || ''}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

// 用最新候选池复核指定名单（按 ucode 命中）：返回 { kept, dropped }
function resolveDesignatedGrabList(designated, poolSlots) {
  const kept = []
  const dropped = []
  const poolUcodes = new Set((poolSlots || []).map(s => s.ucode))
  for (const t of designated || []) {
    if (poolUcodes.has(t.ucode)) kept.push(t)
    else dropped.push(t)
  }
  return { kept, dropped }
}

// 替补分波（2026-12-11）：results 与 targets 一一对应，未尝试为 null。
// 成功口径 = success 或 dryRun（仅 Validate 通过后主动停下的演练单，booking
// 侧保证 dryRun=true 只出现在该路径；业务/技术失败 dryRun=false 不占名额，
// 触发替补顺位）。
// 返回下一波应尝试的下标：按名单顺序取未尝试者，波大小 = 还差的成功数
// （cap 为 null/非法 = 不限制，一波全取，兼容旧行为）；已抢满返回 []。
// 波大小封顶保证并行/批量一波内即使全成功也不会超抢。
function countGrabSuccess(results) {
  return (results || []).filter(r => r && (r.success || r.dryRun)).length
}
function nextGrabWave(targets, results, cap) {
  const pending = []
  for (let i = 0; i < (targets || []).length; i++) {
    if (!results || results[i] == null) pending.push(i)
  }
  const capN = Number(cap)
  if (!Number.isInteger(capN) || capN <= 0) return pending
  const need = capN - countGrabSuccess(results)
  if (need <= 0) return []
  return pending.slice(0, need)
}

// ========================
// 窗口前同步清理判定（PR #52，用户 2026-12-04 拍板）
// ========================
// 判定口径（一轮成功扫描、本轮完整可订集合 availableUcodes）：
// - covered（本轮覆盖了该条目的日期+场馆）：全量轮 = 扫描成功即全域覆盖
//   （与池子刷新同一信任门槛：扫描成功且过暴跌防护才走到判定）；周末限定轮
//   （放号日 11:30–12:30）只覆盖周末/祝日日，工作日条目一律 uncovered。
// - present：covered 且条目 ucode 仍在本轮可订集合内。
// - absent：covered 且已不在可订集合（被别人订走/该时段消失）。
//   注意：以「完整可订集合」为准，绝不用候选池成员资格判定——池子有
//   goodDays 过滤与分片冻结，仍可订的条目也可能不在池子里，会误伤。
// - uncovered：本轮没覆盖该条目 → 不判定（计数不变）。
// - holes（PR #54）：扫描批次补跑后仍失败的 (place, date) 区域 = 本轮「未知」，
//   命中条目一律 uncovered——未知≠缺席，缺席计数不推进也不清零（与周末限定
//   的 uncovered 同语义）。holes 形如 Set<'place|date'> 或 [{place, date}]。
// 返回 Map<ucode, 'present' | 'absent' | 'uncovered'>
function judgeDesignatedSync(targets, availableUcodes, { weekendOnly = false, holes = null } = {}) {
  const avail = availableUcodes instanceof Set ? availableUcodes : new Set(availableUcodes || [])
  const holeSet = holes instanceof Set
    ? holes
    : (Array.isArray(holes) ? new Set(holes.map(h => `${h.place}|${h.date}`)) : null)
  const verdicts = new Map()
  for (const t of targets || []) {
    if (!t || !t.ucode) continue
    if (holeSet && holeSet.has(`${t.place}|${t.date}`)) {
      verdicts.set(t.ucode, 'uncovered')
    } else if (weekendOnly && !isWeekendOrHoliday(t)) {
      verdicts.set(t.ucode, 'uncovered')
    } else if (avail.has(t.ucode)) {
      verdicts.set(t.ucode, 'present')
    } else {
      verdicts.set(t.ucode, 'absent')
    }
  }
  return verdicts
}

// 缺席两轮确认（PR #52）：同一条目连续 confirmRounds 轮 absent 才判移除；
// 中间任一轮 present → 计数清零；uncovered 轮 → 计数不变（不推进也不清零）。
// 状态只存内存：monitor 重启清零 = 重新累计，方向安全（宁可晚移不可误移）。
// observe 时顺带修剪已不在名单中的条目计数，防止状态残留串扰。
class DesignatedAbsenceTracker {
  constructor({ confirmRounds = 2 } = {}) {
    this.confirmRounds = confirmRounds
    this.counts = new Map() // ucode -> 连续缺席轮数
  }

  // targets：当前名单条目；verdicts：judgeDesignatedSync 的返回。
  // 返回本轮达到确认门槛、应移除的 ucode 数组（达到后计数随之清除）。
  observe(targets, verdicts) {
    const alive = new Set()
    const due = []
    for (const t of targets || []) {
      if (!t || !t.ucode) continue
      alive.add(t.ucode)
      const v = verdicts && typeof verdicts.get === 'function' ? verdicts.get(t.ucode) : undefined
      if (v === 'present') {
        this.counts.delete(t.ucode)
      } else if (v === 'absent') {
        const n = (this.counts.get(t.ucode) || 0) + 1
        if (n >= this.confirmRounds) {
          this.counts.delete(t.ucode)
          due.push(t.ucode)
        } else {
          this.counts.set(t.ucode, n)
        }
      }
      // 'uncovered' / 无判定 → 计数原样保留
    }
    for (const k of [...this.counts.keys()]) {
      if (!alive.has(k)) this.counts.delete(k)
    }
    return due
  }

  countOf(ucode) {
    return this.counts.get(ucode) || 0
  }
}

class ReleaseTargetStore {
  constructor({ dir, now = () => Date.now() } = {}) {
    if (!dir) throw new Error('ReleaseTargetStore 需要 dir')
    this.dir = dir
    this.targetsPath = path.join(dir, 'release-targets.json')
    this.archivePath = path.join(dir, 'release-targets-archive.json')
    this.now = now
  }

  _read(file, def) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'))
    } catch {
      return def
    }
  }

  _write(file, data) {
    fs.mkdirSync(this.dir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2))
  }

  _loadTargets() {
    const data = this._read(this.targetsPath, null)
    if (!data || typeof data !== 'object') return { month: null, targets: [], pool: null, successCap: null }
    return {
      month: data.month || null,
      targets: Array.isArray(data.targets) ? data.targets : [],
      pool: data.pool && typeof data.pool === 'object' ? this._normalizePool(data.pool) : null,
      successCap: Number.isInteger(data.successCap) && data.successCap > 0 ? data.successCap : null
    }
  }

  _saveTargets(data) {
    this._write(this.targetsPath, data)
  }

  _loadArchive() {
    const data = this._read(this.archivePath, null)
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  }

  _appendArchive(month, entries) {
    if (!entries || entries.length === 0) return
    const archive = this._loadArchive()
    if (!Array.isArray(archive[month])) archive[month] = []
    archive[month].push(...entries)
    this._write(this.archivePath, archive)
  }

  // 跨月失效：存盘月份与请求月份不一致时，上月残留名单整批入档（窗口结束/未执行），
  // 池子一并作废。返回归一化后的数据对象（调用方继续用并负责保存）。
  _ensureMonth(data, month) {
    if (data.month === month) return data
    if (data.month && Array.isArray(data.targets) && data.targets.length > 0) {
      const removedAt = this.now()
      this._appendArchive(data.month, data.targets.map(t => ({
        ...pickSlotFields(t),
        removedAt,
        reason: REASON_WINDOW_END,
        result: RESULT_NOT_EXECUTED
      })))
    }
    return { month, targets: [], pool: null, successCap: null }
  }

  // 成功上限（替补逻辑）：存 release-targets.json 顶层 successCap（data 文件，
  // 不进 git、部署不覆盖，避开服务器 yaml 种子/update.sh 恢复问题）。
  // null = 不限制（旧行为）。跨月自动失效（_ensureMonth 重置）。
  getSuccessCap(month) {
    const data = this._ensureMonth(this._loadTargets(), month)
    this._saveTargets(data)
    return data.successCap || null
  }

  setSuccessCap(month, cap) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const n = Number(cap)
    data.successCap = Number.isInteger(n) && n > 0 ? n : null
    this._saveTargets(data)
    return data.successCap
  }

  // 当前放号月的指定名单（副本数组）
  list(month) {
    const data = this._ensureMonth(this._loadTargets(), month)
    this._saveTargets(data)
    return data.targets.slice()
  }

  add(month, slot) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const entry = pickSlotFields(slot)
    if (!entry.ucode) return { added: false, count: data.targets.length, targets: data.targets.slice() }
    if (data.targets.some(t => t.ucode === entry.ucode)) {
      this._saveTargets(data)
      return { added: false, count: data.targets.length, targets: data.targets.slice() }
    }
    entry.addedAt = this.now()
    data.targets.push(entry)
    this._saveTargets(data)
    return { added: true, count: data.targets.length, targets: data.targets.slice() }
  }

  // 单条移除 → 入档（默认原因：手动移除）。传 result 时存档条目一并带开抢
  // 结果标签（PR #50 开抢终局即时出名单走这里，reason=开抢结果出名单）。
  // 名单里没有该条时返回 null 且不入档——窗口结束归档/重复调用不会重复归档。
  // 返回被移出的存档条目或 null
  remove(month, ucode, reason = REASON_MANUAL_REMOVE, result = undefined) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const idx = data.targets.findIndex(t => t.ucode === ucode)
    if (idx < 0) {
      this._saveTargets(data)
      return null
    }
    const [entry] = data.targets.splice(idx, 1)
    const archived = { ...pickSlotFields(entry), removedAt: this.now(), reason }
    if (result != null) archived.result = result
    this._appendArchive(month, [archived])
    this._saveTargets(data)
    return archived
  }

  // 切换指定状态：已指定 → 移出入档（手动移除）；未指定 → 加入。slot 需含 ucode
  toggle(month, slot) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const ucode = slot?.ucode
    if (!ucode) return null
    const idx = data.targets.findIndex(t => t.ucode === ucode)
    if (idx >= 0) {
      const [entry] = data.targets.splice(idx, 1)
      this._appendArchive(month, [{ ...pickSlotFields(entry), removedAt: this.now(), reason: REASON_MANUAL_REMOVE }])
      this._saveTargets(data)
      return { designated: false, count: data.targets.length, slot: entry }
    }
    const entry = pickSlotFields(slot)
    entry.addedAt = this.now()
    data.targets.push(entry)
    this._saveTargets(data)
    return { designated: true, count: data.targets.length, slot: entry }
  }

  // 手动清空 → 全部入档（原因：手动清空）。返回清空条数
  clear(month, reason = REASON_MANUAL_CLEAR) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const removedAt = this.now()
    const entries = data.targets.map(t => ({ ...pickSlotFields(t), removedAt, reason }))
    this._appendArchive(month, entries)
    data.targets = []
    this._saveTargets(data)
    return entries.length
  }

  // 开抢窗口结束自动归档：逐条带开抢结果（results: { ucode: 结果标签 }，缺省 未执行），
  // 原因统一 窗口结束自动归档，随后清空名单。返回归档条目数组。
  archiveWindowEnd(month, results = {}) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const removedAt = this.now()
    const entries = data.targets.map(t => ({
      ...pickSlotFields(t),
      removedAt,
      reason: REASON_WINDOW_END,
      result: results[t.ucode] || RESULT_NOT_EXECUTED
    }))
    this._appendArchive(month, entries)
    data.targets = []
    this._saveTargets(data)
    return entries
  }

  // 池子分片（PR #40 定版）：按扫描覆盖域分两片，各带自己的 refreshedAt——
  // weekend = 周末/祝日日，weekday = 工作日晚场日（goodDays 的两类来源）。
  // pool.slots / pool.generatedAt 为派生兼容字段（slots = 两片拼接，
  // generatedAt = 两片 refreshedAt 的较大值），旧读法（计数/复核/反查）不变。
  _splitPoolSlices(slots) {
    const weekend = []
    const weekday = []
    for (const s of slots || []) {
      (isWeekendOrHoliday(s) ? weekend : weekday).push(s)
    }
    return { weekend, weekday }
  }

  _assemblePool(month, weekendSlice, weekdaySlice, pickedUcodes, monthSeen) {
    const we = weekendSlice || { refreshedAt: null, slots: [] }
    const wd = weekdaySlice || { refreshedAt: null, slots: [] }
    return {
      month,
      generatedAt: Math.max(we.refreshedAt || 0, wd.refreshedAt || 0) || null,
      slots: [...(we.slots || []), ...(wd.slots || [])],
      pickedUcodes: Array.isArray(pickedUcodes) ? pickedUcodes.slice() : [],
      monthSeen: !!monthSeen,
      slices: {
        weekend: { refreshedAt: we.refreshedAt || null, slots: (we.slots || []).slice() },
        weekday: { refreshedAt: wd.refreshedAt || null, slots: (wd.slots || []).slice() }
      }
    }
  }

  // 旧存盘（PR #34 形状，无 slices）归一化：整池按 generatedAt 视为两片同刻刷新。
  _normalizePool(pool) {
    if (!pool || typeof pool !== 'object' || pool.slices) return pool
    const split = this._splitPoolSlices((Array.isArray(pool.slots) ? pool.slots : []).map(pickSlotFields))
    return this._assemblePool(
      pool.month,
      { refreshedAt: pool.generatedAt || null, slots: split.weekend },
      { refreshedAt: pool.generatedAt || null, slots: split.weekday },
      pool.pickedUcodes,
      pool.monthSeen
    )
  }

  // 定向扫描/手动生成路径：定向扫描的计算域 = 整个池子域 → 两片齐换、同刻刷新。
  // pickedUcodes = 自动挑选参考（⭐）的 ucode 列表。
  // monthSeen：本月格子在官网是否已可见（展示空池原因用）；不传（null）则保留旧值。
  setPool(month, slots, pickedUcodes = [], monthSeen = null) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const split = this._splitPoolSlices((slots || []).map(pickSlotFields))
    const at = this.now()
    data.pool = this._assemblePool(
      month,
      { refreshedAt: at, slots: split.weekend },
      { refreshedAt: at, slots: split.weekday },
      pickedUcodes,
      monthSeen == null ? !!(data.pool && data.pool.monthSeen) : monthSeen
    )
    this._saveTargets(data)
    return data.pool
  }

  // 定时扫描搭车刷新（PR #40）：poolSlots 为本轮按 goodDays 口径算好的候选池
  // （buildCandidatePool 的输出）。分片覆盖（用户定版）：
  // - 全量轮（覆盖所有日子）：两片都替换、同刻刷新；
  // - 周末限定轮（放号日 11:30–12:30）：只替换周末/祝日片；工作日晚场片冻结在
  //   此前最后一轮全量/定向扫描的状态（内容与 refreshedAt 纹丝不动）。
  // 明确否决：部分扫描整池替换（抹掉没扫到的片）、并集累加（被订走的场变幽灵残留）。
  // ⭐ 同片纪律：周末轮只保留工作日片内的旧 ⭐，再并入本轮新 ⭐。
  // 指定名单独立存于 targets，刷新永不触碰（已指定条目即使退出池子也保留指定，
  // 由开抢前复核/归档处理）。monthSeen 同按片纪律：全量轮权威赋值，
  // 周末轮只许 false→true（本轮没看平日，不能据此断言整月不可见）。
  refreshPool(month, poolSlots, { weekendOnly = false, pickedUcodes = [], monthSeen = null } = {}) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const old = data.pool && data.pool.month === month ? this._normalizePool(data.pool) : null
    const split = this._splitPoolSlices((poolSlots || []).map(pickSlotFields))
    const at = this.now()
    let seen = monthSeen == null ? !!(old && old.monthSeen) : !!monthSeen
    if (weekendOnly && old) {
      const wdSlice = old.slices.weekday
      const keptUcodes = new Set(wdSlice.slots.map(s => s.ucode))
      const mergedPicked = [...new Set([
        ...(Array.isArray(old.pickedUcodes) ? old.pickedUcodes : []).filter(u => keptUcodes.has(u)),
        ...(Array.isArray(pickedUcodes) ? pickedUcodes : [])
      ])]
      if (old.monthSeen) seen = true
      data.pool = this._assemblePool(
        month,
        { refreshedAt: at, slots: split.weekend },
        wdSlice,
        mergedPicked,
        seen
      )
    } else {
      data.pool = this._assemblePool(
        month,
        { refreshedAt: at, slots: split.weekend },
        { refreshedAt: at, slots: split.weekday },
        pickedUcodes,
        seen
      )
    }
    this._saveTargets(data)
    return data.pool
  }

  // 当前放号月的候选池 { month, generatedAt, slots }；无/跨月 → null
  getPool(month) {
    const data = this._ensureMonth(this._loadTargets(), month)
    this._saveTargets(data)
    if (!data.pool || data.pool.month !== month) return null
    return data.pool
  }

  // 按 ucode 或 slotToken 在名单+池子里反查 slot（Telegram 按钮只带 token）
  findSlot(month, id) {
    if (!id) return null
    const data = this._ensureMonth(this._loadTargets(), month)
    const match = s => s && (s.ucode === id || slotToken(s.ucode) === id)
    const inTargets = (data.targets || []).find(match)
    if (inTargets) return { slot: inTargets, designated: true }
    const inPool = (data.pool?.slots || []).find(match)
    if (inPool) return { slot: inPool, designated: false }
    return null
  }

  // 本窗开抢进度（PR #50）：当月存档里带终局结果标签的条数。手动移除/清空
  // 不写 result、窗口结束只写 失败/未执行，所以按结果标签计数即本窗已处理量，
  // 不会把别的操作混进来。/targets 视图展示用；全 0 时调用方不显示这行。
  grabProgress(month) {
    const progress = { processed: 0, booked: 0, taken: 0, dropped: 0 }
    for (const e of this.getArchive(month)) {
      if (!e || typeof e !== 'object') continue
      if (e.result === RESULT_BOOKED) progress.booked += 1
      else if (e.result === RESULT_TAKEN) progress.taken += 1
      else if (e.result === RESULT_REVIEW_DROPPED) progress.dropped += 1
      else continue
      progress.processed += 1
    }
    return progress
  }

  // 存档查看：传 month 返回该月数组；不传返回整份 { month: [...] }
  getArchive(month) {
    const archive = this._loadArchive()
    if (month) return Array.isArray(archive[month]) ? archive[month].slice() : []
    return archive
  }
}

module.exports = {
  ReleaseTargetStore,
  buildCandidatePool,
  sortDesignatedTargets,
  resolveDesignatedGrabList,
  pickSlotFields,
  judgeDesignatedSync,
  DesignatedAbsenceTracker,
  REASON_MANUAL_REMOVE,
  REASON_MANUAL_CLEAR,
  REASON_WINDOW_END,
  REASON_GRAB_OUTCOME,
  REASON_SYNC_REMOVE,
  RESULT_BOOKED,
  RESULT_TAKEN,
  RESULT_FAILED,
  RESULT_REVIEW_DROPPED,
  RESULT_NOT_EXECUTED,
  RESULT_TAKEN_PRE_WINDOW,
  RESULT_SKIPPED_CAP,
  countGrabSuccess,
  nextGrabWave
}
