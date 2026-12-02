/**
 * 放号「指定抢单」名单存储 + 候选池纯函数（PR #34）
 *
 * 规矩（用户 2026-12-03 拍板）：放号日开抢只抢事先指定的场次；指定为空 → 不开抢
 * （自动挑选不再兜底，只作候选池展示参考）。
 *
 * 存储（monitor 的 DATA_DIR 下两个文件，同步 JSON，与 FileStorage 同风格）：
 * - release-targets.json：{ month, targets: [entry], pool: { month, generatedAt, slots } | null }
 *   entry = slot 身份字段白名单 + addedAt。按放号月（YYYY-MM）标记，跨月自动失效：
 *   首次以新月份访问时，上月残留名单整批移入存档（原因=窗口结束自动归档、结果=未执行）。
 * - release-targets-archive.json：{ [month]: [archivedEntry] }
 *   archivedEntry = slot 身份字段 + removedAt + reason（+ result，仅窗口结束自动归档时带）。
 *   移除一律入档不丢弃：单条移除=手动移除、手动清空=手动清空、窗口结束=窗口结束自动归档。
 *
 * 开抢结果标签（窗口结束归档时逐条标注）：已订成 / 失败 / 被 11:00 复核剔除 / 未执行。
 */
const fs = require('fs')
const path = require('path')
const core = require('@tennis-bot/core')
const { isWeekendOrHoliday, parseSlotDayKey, slotToken } = require('@tennis-bot/utils')

const REASON_MANUAL_REMOVE = '手动移除'
const REASON_MANUAL_CLEAR = '手动清空'
const REASON_WINDOW_END = '窗口结束自动归档'

const RESULT_BOOKED = '已订成'
const RESULT_FAILED = '失败'
const RESULT_REVIEW_DROPPED = '被 11:00 复核剔除'
const RESULT_NOT_EXECUTED = '未执行'

// slot 身份字段白名单（存盘只留这些，保证同一 slot 在各路径下标识一致）
const SLOT_FIELDS = ['platform', 'place', 'court', 'courts', 'date', 'time', 'start', 'end', 'dateDisplay', 'uid', 'ucode']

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

// 指定名单开抢顺序：日期 → 时间 → 场馆 → 面（用户口径，不按周末优先级）
function sortDesignatedTargets(list) {
  return (list || []).slice().sort((a, b) => {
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
    if (!data || typeof data !== 'object') return { month: null, targets: [], pool: null }
    return {
      month: data.month || null,
      targets: Array.isArray(data.targets) ? data.targets : [],
      pool: data.pool && typeof data.pool === 'object' ? data.pool : null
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
    return { month, targets: [], pool: null }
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

  // 单条移除 → 入档（默认原因：手动移除）。返回被移出的存档条目或 null
  remove(month, ucode, reason = REASON_MANUAL_REMOVE) {
    const data = this._ensureMonth(this._loadTargets(), month)
    const idx = data.targets.findIndex(t => t.ucode === ucode)
    if (idx < 0) {
      this._saveTargets(data)
      return null
    }
    const [entry] = data.targets.splice(idx, 1)
    const archived = { ...pickSlotFields(entry), removedAt: this.now(), reason }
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

  setPool(month, slots) {
    const data = this._ensureMonth(this._loadTargets(), month)
    data.pool = {
      month,
      generatedAt: this.now(),
      slots: (slots || []).map(pickSlotFields)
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
  REASON_MANUAL_REMOVE,
  REASON_MANUAL_CLEAR,
  REASON_WINDOW_END,
  RESULT_BOOKED,
  RESULT_FAILED,
  RESULT_REVIEW_DROPPED,
  RESULT_NOT_EXECUTED
}
