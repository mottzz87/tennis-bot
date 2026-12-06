/**
 * Edogawa 江戸川区 平台适配器（纯 HTTP 扫描 + Playwright 预约）
 *
 * 扫描（场馆 ≥3 时拆 2 个独立 session 并行，各 session 内 6 请求导航 + 批处理 Next）：
 *  Home → SearchByFacilityCategory → SelectFacility(勾选本组设施) → Next
 *    → SelectDays → SearchCondition(1ヶ月视图) → Next(勾选 some cell) → 时间页
 * 选项：{ releaseMonth } 只查放号月一期；{ weekendOnly } 只查周末/祝日（平日 cell
 * 不进 Next 批次，放号日 11:30–12:30 由 monitor 传入）。
 *
 * 预约（复用 flow 导航 → Playwright 驱动页面）见 ./booking.js。
 *
 * 每次扫描必须用全新 cookie jar：失败的 POST 会污染 session 导致 NRE 500。
 */
const core = require('@tennis-bot/core')
const { isWeekendOrHoliday } = require('@tennis-bot/utils')
const {
  USER_AGENT,
  navigateToMonth,
  queryMonth,
  collectSomeCells,
  collectClosedDays,
  buildNextPayload,
  parseTimePage,
  todayJst,
  addDaysJst,
  daysToEndOfNextMonth
} = require('./flow')
const { bookSlot, prepareSession, bookBatchesWithPreparedSession } = require('./booking')
const { fetchReservationEntries, siteEntryToRecord } = require('./reservations')
const { cancelReservationViaHttp } = require('./cancel')

const PLATFORM_NAME = 'edogawa'

function create() {
  const baseUrl = process.env.EDOGAWA_BASE_URL
  if (!baseUrl) {
    console.warn('[edogawa] EDOGAWA_BASE_URL 未设置，需配置后才可使用')
  }
  return new EdogawaAdapter(baseUrl)
}

class CookieJar {
  constructor() { this.map = new Map() }
  extract(res) {
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : []
    for (const c of sc) {
      const [pair] = c.split(';')
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1))
    }
  }
  header() {
    return [...this.map].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

class EdogawaAdapter {
  constructor(baseUrl) {
    this._baseUrl = (baseUrl || '').replace(/\/+$/, '')
    this.rawCells = []   // 最近一次扫描合并前的原始小时格，见 _scan
    // 跨轮批次失败计数（PR #54 ①）：适配器是 loader 单例，跨轮持久。
    // 扫描期间只读不写（两分片并发安全），统一在 _scan 的 allSettled 之后归约写入。
    this._batchStreaks = new Map()   // batchKey -> { count, alerted }
    this.lastBatchReport = { holes: [], chronicNew: [] }
    // 最近一次成功扫描的申込期間外设施日 [{place, date}]（按天页「－」，
    // 即该设施该日 cell 全为 Status 'time-over'）；null = 本轮无信息
    // （未扫/扫描失败），monitor 据此区分消失原因，绝不推断。见 _scan。
    this.lastClosedDays = null
  }

  get name() {
    return PLATFORM_NAME
  }

  async fetchSlots(platformConfig, options = {}) {
    this.lastBatchReport = { holes: [], chronicNew: [] }
    this.lastClosedDays = null
    if (!this._baseUrl) {
      console.log('[edogawa] BASE_URL 未配置，跳过')
      return []
    }
    const targets = (platformConfig.TARGET_PLACE || []).filter(Boolean)
    if (targets.length === 0) return []
    this._startOffset = Number(platformConfig.SCAN_START_OFFSET) > 0 ? Number(platformConfig.SCAN_START_OFFSET) : 2
    let scanDays = Number(platformConfig.SCAN_DAYS) > 0 ? Number(platformConfig.SCAN_DAYS) : 7
    if (platformConfig.SCAN_UNTIL_NEXT_MONTH_END) {
      scanDays = daysToEndOfNextMonth(addDaysJst(todayJst(), this._startOffset))
    }
    this._scanDays = scanDays
    this._minMinutes = Number(platformConfig.MIN_CONTINUOUS_HOURS) > 0
      ? Number(platformConfig.MIN_CONTINUOUS_HOURS) * 60
      : 120
    this._goldenFilter = Array.isArray(platformConfig.GOLDEN_TIME_FILTER)
      ? platformConfig.GOLDEN_TIME_FILTER
      : []

    if (options.weekendOnly) {
      console.log('[edogawa] 周末/祝日限定扫描（放号日窗口）：平日 some 格不查 Next')
    }
    try {
      return await this._scan(targets, platformConfig, options)
    } catch (e) {
      // 不再吞错返回 []：空数组会被 monitor 当成「扫描成功但无空位」，清空 diff 基线，
      // 下一轮恢复时全量误推。抛给调用方（scanPlatform / 定向扫描 / 手动扫描都有
      // catch 并保留原状态），本轮作废即可。
      console.log(`[edogawa] 扫描失败: ${e.message}`)
      this.rawCells = []
      this.lastBatchReport = { holes: [], chronicNew: [] }
      this.lastClosedDays = null
      throw e
    }
  }

  _createHttp() {
    const jar = new CookieJar()
    const req = async (path, opts = {}) => {
      const headers = { 'User-Agent': USER_AGENT, ...(opts.headers || {}) }
      const cookie = jar.header()
      if (cookie) headers['Cookie'] = cookie
      let res
      try {
        res = await fetch(this._baseUrl + path, { ...opts, headers, redirect: 'manual' })
      } catch (e) {
        throw new Error(`fetch ${path}: ${e.message}`)
      }
      jar.extract(res)
      return res
    }
    return req
  }

  // ---------- 流程步骤 ----------

  // 编排层：场馆 ≥3 时按配置顺序交替拆 2 组、并发跑两个独立 session，最后合并。
  // 失败语义（PR #11 红线）：任一分片抛错 → 整轮抛错，绝不返回部分结果——残缺结果
  // 会被 monitor 当成真实空位集更新 diff 基线。用 allSettled 等两边都落定再抛，
  // 避免先失败一侧返回后另一侧的迟到 rejection 变成未处理异常。
  async _scan(targets, platformConfig, options = {}) {
    const groups = splitTargetGroups(targets)
    const calcStart = Date.now()
    const settled = await Promise.allSettled(groups.map((g, i) =>
      this._scanSession(g, platformConfig, options,
        groups.length > 1 ? `[scan:${i + 1}/${groups.length}]` : '')))
    const failed = settled.find(r => r.status === 'rejected')
    if (failed) throw failed.reason
    const parts = settled.map(r => r.value)
    // PR #54 ①：批次失败 streak 归约（_scanSession 扫描期间只读 streaks，
    // 统一在这里、allSettled 落定且无分片抛错后写入，避免两分片并发写 Map）。
    {
      const holes = []
      const chronicNew = []
      const seenKeys = new Set()
      for (const part of parts) {
        for (const br of part.batchResults || []) {
          seenKeys.add(br.key)
          if (br.mainOk || br.mopUpOk) {
            this._batchStreaks.delete(br.key)
            continue
          }
          const prev = this._batchStreaks.get(br.key) || { count: 0, alerted: false }
          const count = prev.count + 1
          let alerted = !!prev.alerted
          if (br.mopUpAttempted) holes.push({ key: br.key, pairs: br.pairs })
          if (count >= 3 && !alerted) {
            alerted = true
            chronicNew.push({ key: br.key, pairs: br.pairs, count })
          }
          this._batchStreaks.set(br.key, { count, alerted })
        }
      }
      // 全量轮顺带修剪本轮未出现的 streak 键（防 Map 残留）；
      // 定向/周末限定轮只查子集，未出现不等于已恢复，不修剪。
      if (!options.releaseMonth && !options.weekendOnly) {
        for (const k of [...this._batchStreaks.keys()]) {
          if (!seenKeys.has(k)) this._batchStreaks.delete(k)
        }
      }
      this.lastBatchReport = { holes, chronicNew }
    }
    // 申込期間外设施日归约（两分片合并去重）：与 streak 同点写入，保证任一
    // 成功扫描（含定向/周末限定轮）落定后 lastClosedDays 都是本轮口径；
    // 失败轮在 fetchSlots 的 catch 里已重置为 null。
    {
      const seenClosed = new Set()
      const closedDays = []
      for (const part of parts) {
        for (const cd of part.closedDays || []) {
          const k = `${cd.place}|${cd.date}`
          if (seenClosed.has(k)) continue
          seenClosed.add(k)
          closedDays.push(cd)
        }
      }
      this.lastClosedDays = closedDays
    }
    // 定向扫描无匹配期：各分片 periodCount 均为 0，与单 session 时一样直接返回 []
    if (parts.every(p => p.periodCount === 0)) return []
    const slots = parts.flatMap(p => p.slots)
    const someTotal = parts.reduce((a, p) => a + p.someTotal, 0)
    const facilityCount = parts.reduce((a, p) => a + p.selectedCount, 0)
    const periodCount = parts.length ? parts[0].periodCount : 0
    console.log(`[edogawa] ${facilityCount} 设施 ${this._scanDays}天窗口(${periodCount}期), some cells: ${someTotal}`)
    if (someTotal === 0) {
      console.log(`[edogawa] ${facilityCount} 设施 ${this._scanDays}天窗口内无 some 空位`)
      return []
    }
    // 打场地组标签（硬地/人工芝等），拼接时同组才拼，避免混合类型拼成一段
    for (const s of slots) {
      s.group = core.resolveCourtGroup(s.court, s.place, platformConfig)
    }
    // 合并前的原始小时格：monitor 用它在「查看空位」里按其它阈值临时重合并，
    // 这样按 3h/4h 查看无需改配置、也无需重新抓取。双 session 时为两分片之和。
    this.rawCells = slots
    // 优先块长切块（用户 2026-12-06 定）：默认优先 2h（余段 3h 成块），
    // MERGE_PREFER_HOURS 可改优先块长（3/4）；不保留黄金断点、不再走最长合并。
    const preferMin = Number(platformConfig.MERGE_PREFER_HOURS) > 0 ? Number(platformConfig.MERGE_PREFER_HOURS) * 60 : 120
    const merged = core.mergePreferChunks(slots, preferMin, this._minMinutes)
    if (merged.length !== slots.length) {
      console.log(`[edogawa] 合并连续时段: ${slots.length} → ${merged.length} (阈值 ${this._minMinutes / 60}h, 优先 ${preferMin / 60}h 切块)`)
    }
    console.log(`[edogawa] 计算耗时: ${formatElapsed(Date.now() - calcStart)}`)
    return merged
  }

  // 单 session 扫描：独立 cookie 罐，自行导航并只查本组场馆。
  // 同一 session 内各期与 Next 批次仍严格串行（Next 模型必须匹配本 session 当前
  // SearchCondition 状态，并发会互相踩）；并行只发生在 session 之间（上限 2）。
  async _scanSession(targets, platformConfig, options = {}, tag = '') {
    const req = this._createHttp()
    // 1-5. 导航到 SelectDays 页（窗口超 1ヶ月 自动拆多期，但不在导航阶段提前查询）
    const nav = await navigateToMonth(req, targets, this._scanDays, this._startOffset)
    if (!nav) throw new Error(`导航失败（navigateToMonth 返回空），本轮扫描作废${tag ? ` ${tag}` : ''}`)
    const { selected, formFields, token3, periods } = nav

    // 定向扫描（放号日）：只查放号月那一期，跳过其它期，省掉当月期的 Next+时间页请求。
    // 各期的 queryMonth/Next 互相独立（共用导航阶段的 formFields/token3），跳期不影响后续期。
    let periodsToScan = periods
    if (options.releaseMonth) {
      periodsToScan = periods.filter(p =>
        String(p.startDate || '').slice(0, 7) === options.releaseMonth ||
        String(p.endDate || '').slice(0, 7) === options.releaseMonth)
      console.log(`[edogawa]${tag} 定向扫描：仅查 ${options.releaseMonth} 期（${periodsToScan.length}/${periods.length} 期）`)
    }

    // 6-8. 每期：SearchCondition → 勾选 some cell（每批 ≤10，服务端 E-203-000018 限制）→ Next → 时间页 → vacant slots。
    // 站点要求 Next 的模型必须匹配当前 session 的 SearchCondition，因此必须"查一期、接着处理该期 Next"，再进入下一期。
    const slots = []
    const BATCH = 10
    let someTotal = 0
    const batchResults = []
    const failedBatches = []   // { period, batch, index, br }，主轮失败批次，待补跑判定
    const closedDayMap = new Map()   // place|date -> {place, date}，本 session 各期申込期間外设施日
    for (const p of periodsToScan) {
      const month = await queryMonth(req, formFields, token3, p.startDate, p.displayTerm, { throwOnError: true })
      // 申込期間外（「－」）从同一份模型提取，与 some cell 收集互不影响；
      // 周末限定轮也用全量模型判（平日 cell 不进 Next 不影响按天状态）。
      // 提取不可用时按无信息处理（本期不产生关闭日），绝不拖垮扫描本身——
      // 与「拿不到按天状态就照常处理」的口径一致。
      if (typeof collectClosedDays === 'function') {
        for (const cd of collectClosedDays(month)) {
          closedDayMap.set(`${cd.place}|${cd.date}`, cd)
        }
      }
      let cells = collectSomeCells(month, p.startDate, p.endDate)
      // 周末限定（放号日 11:30–12:30，monitor 传入）：在适配器层就把平日 cell 剔掉，
      // 平日 some 格根本不进 Next 批次——省的是真实请求量，不是扫回来再过滤。
      // 判定口径与 monitor 一致（isWeekendOrHoliday：土/日 + 日本祝日表）。
      if (options.weekendOnly) {
        const all = cells.length
        cells = cells.filter(c => isWeekendOrHoliday({ date: String(c.cell?.UseDate || '').slice(0, 10) }))
        if (cells.length !== all) {
          console.log(`[edogawa]${tag} 周末限定 ${p.startDate}: some ${all} → ${cells.length}（平日跳过 Next）`)
        }
      }
      someTotal += cells.length
      for (let i = 0; i < cells.length; i += BATCH) {
        const batch = cells.slice(i, i + BATCH)
        const br = {
          key: batchKeyOf(p.startDate, batch),
          pairs: dedupPairs(batch),
          mainOk: false,
          mopUpAttempted: false,
          mopUpOk: false
        }
        batchResults.push(br)
        const r = await this._runBatch(req, month, batch, formFields, token3, p, tag, i)
        br.mainOk = r.ok
        if (r.ok) slots.push(...r.slots)
        else failedBatches.push({ period: p, batch, index: i, br })
      }
    }

    // PR #54 ① 补跑：主轮失败且「上轮 streak + 1 >= 2」（即连续第 2 轮起失败）的
    // 批次进本轮补跑队列，主采集完成后、结果返回前补跑。本方法内只读 streaks
    // （两分片并发安全），计数归约统一在 _scan 做。
    for (const fb of failedBatches) {
      const prevCount = this._batchStreaks.get(fb.br.key)?.count || 0
      if (prevCount + 1 < 2) continue
      fb.br.mopUpAttempted = true
      const p = fb.period
      for (let n = 1; n <= 2; n++) {
        if (n > 1) await new Promise(r => setTimeout(r, 1000))
        let ok = false
        let mopSlots = []
        try {
          // 每次补跑先刷新该期 session 模型（Next 模型必须匹配当前 SearchCondition）
          const newMonth = await queryMonth(req, formFields, token3, p.startDate, p.displayTerm, { throwOnError: true })
          let cells2 = collectSomeCells(newMonth, p.startDate, p.endDate)
          if (options.weekendOnly) {
            cells2 = cells2.filter(c => isWeekendOrHoliday({ date: String(c.cell?.UseDate || '').slice(0, 10) }))
          }
          const keySet = new Set(fb.batch.map(cellKeyOf))
          const matched = cells2.filter(c => keySet.has(cellKeyOf(c)))
          if (matched.length === 0) {
            // 原批次 cells 已消失（被订走/状态变化）：无可补，视为补跑成功、slots 为空
            ok = true
          } else {
            const rr = await this._runBatch(req, newMonth, matched, formFields, token3, p, tag, fb.index)
            ok = rr.ok
            mopSlots = rr.slots
          }
        } catch (e) {
          // queryMonth 刷新失败 = 本次补跑失败（_runBatch 内部失败已记日志，不抛）
          ok = false
        }
        console.log(`[edogawa]${tag} 补跑批次 (${p.startDate}, ${fb.index}) 第${n}次：${ok ? '成功' : '失败'}`)
        if (ok) {
          fb.br.mopUpOk = true
          slots.push(...mopSlots)
          break
        }
      }
    }
    return { slots, someTotal, selectedCount: selected.length, periodCount: periodsToScan.length, batchResults, closedDays: [...closedDayMap.values()] }
  }

  // 单批执行：buildNextPayload → POST Next → 校验 Result → GET 时间页 → parseTimePage。
  // 任一步失败记日志并返回 { ok: false, slots: [] }（吸收，不抛、不整轮作废），
  // 由主循环的 streak/补跑机制兜底（PR #54 ①）。
  // 注：parseTimePage 抛错在此 catch 记为批次失败——这是有意的行为收敛：
  // 主循环原现状是 parseTimePage 抛错整轮作废，现改为只丢该批、走 streak/补跑。
  // `if (!timeUrl)` 的静默跳过同样记为批次失败。
  async _runBatch(req, month, batch, formFields, token3, period, tag, batchIndex = 0) {
    const i = batchIndex
    let fd4
    try {
      fd4 = buildNextPayload(month, batch, formFields, token3, period.startDate, period.displayTerm)
    } catch (e) {
      console.log(`[edogawa]${tag} Next 批次失败 (${period.startDate}, ${i}): ${e.message}`)
      return { ok: false, slots: [] }
    }
    let res
    try {
      res = await req('/user/AvailabilityCheckApplySelectDays/Next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: fd4.toString()
      })
    } catch (e) {
      console.log(`[edogawa]${tag} Next 请求失败 (${period.startDate}, ${i}): ${e.message}`)
      return { ok: false, slots: [] }
    }
    let nextBody
    try {
      nextBody = await res.text()
    } catch (e) {
      console.log(`[edogawa]${tag} Next 请求失败 (${period.startDate}, ${i}): ${e.message}`)
      return { ok: false, slots: [] }
    }
    if (!nextBody.includes('Result')) {
      console.log(`[edogawa]${tag} Next 异常响应 (${period.startDate}): ${nextBody.slice(0, 120)}`)
      return { ok: false, slots: [] }
    }
    let nextInfo
    try {
      nextInfo = JSON.parse(JSON.parse(nextBody))
    } catch (e) {
      console.log(`[edogawa]${tag} Next 异常响应 (${period.startDate}): ${nextBody.slice(0, 120)}`)
      return { ok: false, slots: [] }
    }
    if (nextInfo.Result !== 'Ok') {
      console.log(`[edogawa]${tag} Next 批次失败 (${period.startDate}, ${i}): ${JSON.stringify(nextInfo.Information)}`)
      return { ok: false, slots: [] }
    }
    const timeUrl = nextInfo.Information?.MessageId || ''
    if (!timeUrl) {
      console.log(`[edogawa]${tag} Next 批次失败 (${period.startDate}, ${i}): 时间页地址缺失`)
      return { ok: false, slots: [] }
    }
    let timeHtml
    try {
      res = await req(timeUrl.startsWith('.') ? '/user/' + timeUrl.slice(2) : timeUrl)
      timeHtml = await res.text()
    } catch (e) {
      console.log(`[edogawa]${tag} 时间页请求失败: ${e.message}`)
      return { ok: false, slots: [] }
    }
    try {
      return { ok: true, slots: parseTimePage(timeHtml) }
    } catch (e) {
      console.log(`[edogawa]${tag} 时间页解析失败 (${period.startDate}, ${i}): ${e.message}`)
      return { ok: false, slots: [] }
    }
  }

  async book(slotData, platformConfig) {
    return bookSlot(this, slotData, platformConfig)
  }

  // 放号窗口预热（ADDITIVE）：仅在放号日由 booking-service /api/book/prepare 调用。
  // 单会话：先登录，常驻首个目标的时间选择页（无目标或时间页不可达时退回 Home）。
  // 常规 book() 不变。
  async prepare(platformConfig, slot) {
    return prepareSession(this, platformConfig, slot)
  }

  // 放号窗口批量抢场（ADDITIVE）：单会话内按优先级逐批抢（每批 1 个时段，一次申请）。
  // opts.serveInsert（PR #51）：批次间隙插入单条的服务钩子，透传给批量循环。
  async bookPrepared(prepared, slots, platformConfig, opts) {
    return bookBatchesWithPreparedSession(this, prepared, slots, platformConfig, opts)
  }

  // 官网预约取消（纯 HTTP，按次登录）：在官网列表定位记录对应的条目，
  // 走「选取消 → Next → 确认页提交」并回读验证。见 ./cancel.js 的探查结论。
  async cancelReservation(record) {
    return cancelReservationViaHttp(this._baseUrl, record)
  }

  // 官网预约同步（只读）：登录官网读预约列表，映射成 bot 预约记录形状返回。
  // 给 booking-service 的定时同步对账用（用户直接在官网订的场次补进服务器）。
  async fetchReservationRecords(platformConfig) {
    const placeNames = Object.keys(platformConfig?.PLACE_MAP || {}).sort((a, b) => b.length - a.length)
    const entries = await fetchReservationEntries(placeNames)
    return entries.map(e => siteEntryToRecord(e, platformConfig))
  }
}

// 场馆拆组（确定性）：≤2 个场馆不拆（单 session，行为与并行化之前一致）；
// ≥3 个按配置顺序交替分配到 2 组（[A,B,C,D] → {A,C} / {B,D}），让 some 格
// 负载大致均衡（实测分布下交替分组两组约 204 / 157 格）。分组只看配置顺序，
// 不依赖运行时数据，保证每轮拆法稳定、日志可对照。
function splitTargetGroups(targets) {
  if (!Array.isArray(targets) || targets.length <= 2) return [targets]
  const groups = [[], []]
  targets.forEach((t, i) => groups[i % 2].push(t))
  return groups
}

// 批次标识（PR #54 ①）：与 flow.collectSomeCells 的去重键同口径。
// 条目缺 facility/row/cell 时（测试桩异形条目）用可选链兜底拼
// entry.place/periodStart/date，绝不抛错。
function cellKeyOf(entry) {
  const facilityCode = entry?.facility?.FacilityCode ?? entry?.place ?? ''
  const groupCode = entry?.row?.DisplayGroupCode ?? entry?.periodStart ?? ''
  const dateRaw = entry?.cell?.UseDate ?? entry?.date ?? entry?.periodStart ?? ''
  return `${facilityCode}|${groupCode}|${String(dateRaw).slice(0, 10)}`
}

function batchKeyOf(periodStart, batch) {
  return `${periodStart}|${(batch || []).map(cellKeyOf).join(',')}`
}

function cellPairOf(entry) {
  return {
    place: entry?.facility?.FacilityName ?? entry?.place ?? '',
    date: String(entry?.cell?.UseDate ?? entry?.date ?? entry?.periodStart ?? '').slice(0, 10)
  }
}

// batch 的 cellPairOf 数组（按 place|date 去重）
function dedupPairs(batch) {
  const seen = new Set()
  const out = []
  for (const entry of batch || []) {
    const pair = cellPairOf(entry)
    const k = `${pair.place}|${pair.date}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push(pair)
  }
  return out
}

// ms → "40s" / "1m20s"
function formatElapsed(ms) {
  const s = Math.round(ms / 1000)
  const m = Math.floor(s / 60)
  const rem = s % 60
  return m > 0 ? `${m}m${String(rem).padStart(2, '0')}s` : `${s}s`
}

module.exports = { create, splitTargetGroups, cellKeyOf, batchKeyOf, cellPairOf }
