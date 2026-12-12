/**
 * Booking Service
 *
 * 独立 HTTP 预约服务
 * - 最多 BOOKING_MAX_CONCURRENT 个预约并行（默认 3），同一时段去重，网络类失败重试
 * - 通过 platform adapter 执行实际预约
 * - 预约成功后记录到 storage
 * - 提供预约数据查询 API
 *
 * API:
 *   POST /api/book            { platform, slot }       单时段（常规路径；开抢批量进行中时同平台单条入队，批次间隙用常驻会话插入订，见 PR #51）
 *   POST /api/book            { platform, slots }      批量（放号窗口：单会话顺序抢）
 *   POST /api/book/prepare    { platform, slot? }      放号窗口预热：先登录+常驻首个目标的时间选择页（单会话；无目标时常驻 Home）
 *   GET  /api/booked           -> 全部预约记录
 *   GET  /api/booked/schedule  -> 未开始预约（按时间排序）
 *   POST /api/booked/disable-reminder  { uid }
 *   POST /api/booked/cancel   { uid }                  官网真取消（江户川/市川，回读验证后同步移除本地记录）
 *   POST /api/booked/sync     -> 手动触发官网预约同步对账（江户川，只读）
 *   POST /api/config/reload   -> 从 Monitor 热重拉配置并生效（失败保留现有配置，如实返回结果）
 *   DELETE /api/booked/:uid
 *   GET  /status               -> { busy, activeCount, currentTasks, parkedCount, parkedSession, batchRunning }
 */
// 日志时间戳前缀（PR #30，PR #31 瘦身为 [MM.DD HH:mm:ss]）：必须最先装——pm2 文件日志每行带
const { installLogTimestamps, formatDurationShort } = require('@tennis-bot/utils/log-timestamp')
installLogTimestamps()
require('@tennis-bot/config/loadEnv')()
const http = require('http')
const { loadPlatform } = require('@tennis-bot/platform')
const FileStorage = require('@tennis-bot/storage/file/FileStorage')
const { parseSlotDayKey, parseSlotStartDateTimeSafe, slotToken, isReleaseWindow, jstParts, jstDateKey, normalizeReleaseReminder } = require('@tennis-bot/utils')
const ConfigManager = require('@tennis-bot/config')
const { reconcileBookedSlots } = require('./sync')
const { createConfigReloader } = require('./config-reload')
const { createParkedSessionManager } = require('./parked-session')
const { createBookInsertQueue } = require('./book-insert-queue')
const fs = require('fs')
const path = require('path')

const DATA_DIR = process.env.BOOKING_DATA_DIR || path.resolve(__dirname, '../../data')
const PORT = process.env.BOOKING_PORT || 4000
const MONITOR_HOST = process.env.MONITOR_HOST || ''

const storage = new FileStorage(DATA_DIR)
const config = new ConfigManager(DATA_DIR)

// uid 参数可能是完整 ucode/uid，也可能是 slotToken（按钮 callback_data 有 64 字节限制）
function matchBooked(s, id) {
  return s.uid === id || s.ucode === id || slotToken(s.ucode || s.uid) === id
}

const configReloader = createConfigReloader({ monitorHost: MONITOR_HOST, config, fetchConfig: fetchConfigFromMonitor })

// 配置加载（启动）：跨服模式从 Monitor API 获取，失败回退本地文件；本地模式从文件加载
async function loadConfig() {
  if (!MONITOR_HOST) {
    console.log('[booking-service] 本地模式，从文件加载配置')
    config.load()
    return
  }
  console.log(`[booking-service] 跨服模式，从 Monitor 拉取配置: ${MONITOR_HOST}`)
  const r = await configReloader.reload()
  if (r.success) {
    console.log(`[booking-service] 配置加载完成，平台: ${r.platforms.join(', ')}`)
  } else {
    console.error(`[booking-service] 从 Monitor 拉取配置失败，回退本地文件:`, r.message)
    config.load()
  }
}

// 配置热重拉（POST /api/config/reload）：与启动加载的区别是失败时保留现有配置、
// 不回退本地文件，并把结果如实返回给调用方（monitor /set 后会顺手调一次）。
async function reloadConfig() {
  const r = await configReloader.reload()
  if (r.success) {
    console.log(`[booking-service] 配置重拉成功（source=${r.source}，平台: ${(r.platforms || []).join(', ')}）`)
  } else {
    console.error(`[booking-service] 配置重拉失败，保留现有配置: ${r.message}`)
  }
  return r
}

function fetchConfigFromMonitor() {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/status', MONITOR_HOST)
    const req = http.get(url.href, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`Monitor 返回 HTTP ${res.statusCode}`))
        try {
          const parsed = JSON.parse(data)
          resolve(parsed.config)
        } catch { reject(new Error('解析失败')) }
      })
    })
    // 原实现无超时：Monitor 半死（连得上不回话）会把启动/重拉一直挂住，加 10 秒上限
    req.setTimeout(10000, () => { req.destroy(new Error('从 Monitor 拉取配置超时（10s）')) })
    req.on('error', reject)
  })
}

let activeCount = 0
const activeTasks = new Map() // key -> { platform, slot, startedAt }
const MAX_CONCURRENT = Number(process.env.BOOKING_MAX_CONCURRENT) > 0 ? Number(process.env.BOOKING_MAX_CONCURRENT) : 3
const RETRYABLE_BOOKING_MESSAGE = /timeout|timed out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|net::ERR|navigation failed|50[0-9]/i

// 放号窗口预热会话（单会话：仅放号日 11:45 由 monitor 创建；PR #32 起批次
// 借用不销毁，保留保活到过期上限「抢场截止 + 5 分钟」供后续批次复用，兜底
// 下限 30 分钟；日常不保留登录会话，扫描仍走游客流程）
// 单点登录限制：同一账号只能有一个会话，多浏览器会互相顶掉，所以只常驻一个。
// 生命周期（park/借用/收尾/过期顺延）见 ./parked-session；硬销毁上限的计算
// 见 ./park-policy（preparedExpireAt：截止 + 5 分钟与 30 分钟兜底取较晚者）
let preparing = false // 正在 prepare（防重复并发）
let batchRunning = false // 批量顺序抢进行中（防重复调用）
let batchPlatform = null // 批量进行中的平台（PR #51：插入排队只对同平台单条生效）
const parkStore = createParkedSessionManager({ isBatchRunning: () => batchRunning })

// 开抢进行中单条预约的插入队列（PR #51）：批量进行中同平台单条不另起
// 登录（官网单点登录会踢掉常驻会话），先进队挂起；批量链每批之间经
// serveInsert 钩子取走队头一笔、用同一常驻会话订掉；批次结束没轮到的
// 在收尾时走日常路径。队列本体见 ./book-insert-queue。
const insertQueue = createBookInsertQueue()
const INSERT_QUEUE_TIMEOUT_MS = 40 * 60 * 1000 // 与 server.requestTimeout 对齐的兜底，防无限挂起

// ===== 官网预约同步（江户川，只读）=====
// 用户直接在官网订的场次不经过 bot，服务器没有记录（守卫看不到、提醒不发）。
// 每 SYNC_INTERVAL 登录官网读预约列表对账：补新增、删官网已取消的未来记录。
// 跳过条件：预约执行中 / 批量抢 / 预热会话占用（官网单会话，互踢）、
// 放号日 11:00–12:20（保护预热单会话）。抓取失败整轮跳过，不动本地数据。
const SYNC_INTERVAL_MS = (Number(process.env.BOOKING_SYNC_INTERVAL_MINUTES) > 0 ? Number(process.env.BOOKING_SYNC_INTERVAL_MINUTES) : 30) * 60 * 1000
let syncRunning = false
let cancelRunning = false // 官网取消进行中（与同步/预订互斥：官网单点登录，互踢）
let lastSync = null // { at, trigger, ok, added, removed, backfilled, message }

function inSyncReleaseBlock(platformConfig) {
  const r = normalizeReleaseReminder(platformConfig?.RELEASE_REMINDER)
  if (!r) return false
  const p = jstParts()
  if (p.d !== r.day) return false
  const cur = p.h * 60 + p.mi
  return cur >= 11 * 60 && cur < 12 * 60 + 20
}

async function runBookingSync(trigger) {
  if (syncRunning) return { success: false, message: '同步进行中' }
  if (cancelRunning) {
    console.log(`[booking-sync] 官网取消进行中，本轮跳过（trigger=${trigger}）`)
    return { success: false, message: '官网取消进行中，本轮跳过' }
  }
  if (activeCount > 0 || batchRunning || parkStore.current() || preparing) {
    const message = '预约/预热占用中，本轮跳过'
    console.log(`[booking-sync] ${message}（trigger=${trigger}）`)
    return { success: false, message }
  }
  const adapter = loadPlatform('edogawa')
  if (!adapter || typeof adapter.fetchReservationRecords !== 'function') {
    return { success: false, message: 'edogawa 适配器不可用' }
  }
  const platformConfig = config.getPlatform('edogawa')
  if (inSyncReleaseBlock(platformConfig)) {
    const message = '放号窗口保护期，本轮跳过'
    console.log(`[booking-sync] ${message}（trigger=${trigger}）`)
    return { success: false, message }
  }
  syncRunning = true
  try {
    const siteRecords = await adapter.fetchReservationRecords(platformConfig)
    const locals = await storage.getBookedSlots()
    const { added, removed, next, suspectEmpty, backfilled } = reconcileBookedSlots(locals, siteRecords, jstDateKey())
    if (suspectEmpty) {
      console.log('[booking-sync] 警告：官网列表为空但本地有未来记录，拒绝删除（疑似页面异常）')
    }
    if (added.length || removed.length || backfilled.length) {
      const livePath = path.join(DATA_DIR, 'bookedSlots.json')
      if (fs.existsSync(livePath)) {
        fs.copyFileSync(livePath, path.join(DATA_DIR, `bookedSlots.json.bak-sync-${Date.now()}`))
      }
      await storage.saveBookedSlots(next)
    }
    for (const r of added) console.log(`[booking-sync] 新增 ${r.place} ${r.court} ${r.date} ${r.time}（官网同步）`)
    for (const r of removed) console.log(`[booking-sync] 删除 ${r.place} ${r.court} ${r.date} ${r.time}（官网已无此预约）`)
    for (const r of backfilled) console.log(`[booking-sync] 回填金额 ${r.place} ${r.court} ${r.date} ${r.time}（totalFee ${r.totalFee}）`)
    lastSync = { at: Date.now(), trigger, ok: true, added: added.length, removed: removed.length, backfilled: backfilled.length }
    console.log(`[booking-sync] 完成（trigger=${trigger}）：官网 ${siteRecords.length} 条，新增 ${added.length}，删除 ${removed.length}，回填 ${backfilled.length}`)
    return { success: true, siteCount: siteRecords.length, added: added.map(r => r.uid), removed: removed.map(r => r.uid), backfilled: backfilled.map(r => r.uid), suspectEmpty }
  } catch (e) {
    lastSync = { at: Date.now(), trigger, ok: false, message: e.message }
    console.log(`[booking-sync] 失败（trigger=${trigger}），本地数据未动：`, e.message)
    return { success: false, message: e.message }
  } finally {
    syncRunning = false
  }
}

// 预热会话的常驻/借用/收尾/过期销毁已抽到 ./parked-session（parkStore），
// 本文件只做接线：prepare 成功 → parkStore.park；批量抢 → borrow +
// settleAfterBatch；/status 与同步守卫读 parkStore.current()。

// ========================
// Helpers
// ========================
function getFutureSlots(slots) {
  const now = Date.now()
  return slots.filter(s => {
    const start = parseSlotStartDateTimeSafe(s)
    return start && start.getTime() > now
  })
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(body)) } catch { reject(new Error('Invalid JSON')) }
    })
    req.on('error', reject)
  })
}

function json(res, data, status = 200) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(data))
}

// 放号窗口预热（ADDITIVE）：单会话先登录 + 常驻首个目标的时间选择页
// （无目标或时间页不可达时退回常驻 Home）。
// 幂等：已有未过期预热会话时直接返回它（复用，不重新登录——单点登录，
// 重登会顶掉待命中的会话）；已过期由 parkStore 先销毁再照常新建；
// 正在 prepare 时返回 Duplicate。
// 仅放号日 11:45 由 monitor 调用一次；日常不调用。
async function handlePrepare(body) {
  const { platform: platformName, slot } = body
  if (!platformName) {
    return { success: false, message: '缺少参数 platform' }
  }
  const existing = parkStore.reuseCandidate()
  if (existing) {
    console.log('[放号] 预热 复用既有会话（未重新登录）')
    return { success: true, message: '预热会话已存在（复用）', loginVerified: existing.loginVerified ?? null, preparedAt: existing.preparedAt, timeUrl: existing.timeUrl || null, parkedTarget: existing.parkedTarget || null }
  }
  if (preparing) {
    return { success: false, message: 'Duplicate' }
  }
  const adapter = loadPlatform(platformName)
  if (!adapter || typeof adapter.prepare !== 'function') {
    return { success: false, message: `平台 ${platformName} 不支持预热` }
  }
  const platformConfig = config.getMergedConfig(platformName)
  if (platformConfig.enabled === false) {
    return { success: false, message: `平台 ${platformName} 未启用` }
  }
  preparing = true
  const prepStartedAt = Date.now()
  try {
    const result = await adapter.prepare(platformConfig, slot)
    if (!result.success) {
      // 放号日里程碑（PR #30 打点，PR #31 短句）：预热结果统一打点，方式/耗时在 booking 侧才知道
      console.log(`[放号] 预热 失败 ${result.message || '未知'} ${formatDurationShort(Date.now() - prepStartedAt)}`)
      return result
    }
    parkStore.park(result)
    console.log(`[放号] 预热 成功 ${result.httpSession ? 'HTTP' : '浏览器'} ${formatDurationShort(Date.now() - prepStartedAt)}`)
    return { success: true, message: result.timeUrl ? '预热完成，单会话已常驻时间选择页' : '预热完成，单会话已常驻 Home', loginVerified: result.loginVerified ?? null, preparedAt: result.preparedAt, timeUrl: result.timeUrl || null, parkedTarget: result.parkedTarget || null }
  } catch (e) {
    console.log(`[放号] 预热 失败 ${e.message} ${formatDurationShort(Date.now() - prepStartedAt)}`)
    return { success: false, message: e.message }
  } finally {
    preparing = false
  }
}

// [放号] 里程碑短标签（与 edogawa booking.js 的 msLabel 同口径：短场馆名+面 月-日 时段）
function insertLabel(slot, platformConfig) {
  const short = platformConfig?.PLACE_MAP?.[slot?.place]?.short
  return `${short || slot?.place || ''}${slot?.court || ''} ${String(slot?.date || '').slice(5)} ${slot?.time || ''}`
}

// 预约成功落一条本地记录（与 handleBook/handleBookBatch 的记录形状一致；
// 按 uid/ucode 去重，已有则跳过）。插入单条订成时用：批量结果回传后
// handleBookBatch 的批量落记录也会处理同 uid，靠这里的去重防双写。
async function appendBookedRecord(platformName, slot, fee) {
  const bookedSlots = await storage.getBookedSlots()
  const ucode = slot.ucode || `${slot.place}_${slot.court}_${slot.date}_${slot.time}`
  if (bookedSlots.some(s => s.uid === slot.uid || s.ucode === ucode)) return false
  bookedSlots.push({
    uid: slot.uid || ucode,
    ucode,
    platform: platformName,
    place: slot.place,
    court: slot.court,
    courts: slot.courts || null,
    date: slot.date,
    time: slot.time,
    dateDisplay: slot.dateDisplay || '',
    reminderEnabled: true,
    facilityFee: fee?.facility ?? null,
    lightingFee: fee?.lighting ?? null,
    totalFee: fee?.total ?? null,
    bookedAt: Date.now(),
    create: new Date().toLocaleString()
  })
  await storage.saveBookedSlots(bookedSlots)
  return true
}

// PR #51：开抢进行中同平台单条入队挂起。返回的 Promise 在该笔被间隙
// 服务（批次内同会话订）或批次收尾走日常路径时 settle；40 分钟兜底
// 超时先摘队再回失败——避免无限挂起，也避免回了失败之后又被订成。
function enqueueBookInsert(platformName, slot, taskKey) {
  if (insertQueue.has(taskKey)) {
    return { success: false, message: 'Duplicate' }
  }
  return new Promise(resolve => {
    const entry = {
      key: taskKey, platform: platformName, slot, enqueuedAt: Date.now(),
      settled: false, timer: null,
      settle(result) {
        if (entry.settled) return
        entry.settled = true
        if (entry.timer) clearTimeout(entry.timer)
        resolve(result)
      }
    }
    entry.timer = setTimeout(() => {
      if (insertQueue.remove(taskKey)) {
        console.log(`[放号] 插入单条 超时摘队 ${insertLabel(slot)}`)
        entry.settle({ success: false, message: '开抢排队超时，请稍后再试' })
      }
    }, INSERT_QUEUE_TIMEOUT_MS)
    if (entry.timer.unref) entry.timer.unref()
    insertQueue.enqueue(entry)
    console.log(`[放号] 插入单条 排队 ${insertLabel(slot)}（队列 ${insertQueue.size()}）`)
  })
}

// PR #51：批次结束收尾——队列里没轮到的单条走常规日常路径逐笔订掉
// （FIFO 串行：日常路径每笔各自登录，并行会互踢）。日常登录会顶掉官
// 网会话：若常驻会话被 settle 保留，先销毁它再走日常——否则它的保活
// 重登可能反踢正在订的日常单，下一波开抢也会借到被踢死的会话；销毁
// 后下一波走无常驻会话的常规路径。队列为空时完全不碰常驻会话。
async function drainInsertQueue() {
  const leftovers = insertQueue.drainAll()
  if (leftovers.length === 0) return
  if (parkStore.current()) {
    console.log('[booking-service] 插入单条收尾：先销毁保留的常驻会话，再走日常路径')
    parkStore.destroyCurrent()
  }
  for (const entry of leftovers) {
    console.log(`[放号] 插入单条 收尾日常 ${insertLabel(entry.slot)}`)
    try {
      const r = await handleBook({ platform: entry.platform, slot: entry.slot })
      if (r.success) console.log(`[放号] 插入单条 已订 ${insertLabel(entry.slot)}`)
      else console.log(`[放号] 插入单条 失败 ${insertLabel(entry.slot)} ${r.message || ''}`)
      entry.settle(r)
    } catch (e) {
      entry.settle({ success: false, message: e.message })
    }
  }
}

async function handleBook(body) {
  const { platform: platformName, slot } = body
  if (!platformName || !slot) {
    return { success: false, message: '缺少参数 platform 或 slot' }
  }
  const taskKey = slot.uid || slot.ucode || `${slot.place}_${slot.court}_${slot.date}_${slot.time}`
  if (activeTasks.has(taskKey)) {
    return { success: false, message: 'Duplicate' }
  }

  const adapter = loadPlatform(platformName)
  if (!adapter) {
    return { success: false, message: `平台 ${platformName} 未找到` }
  }

  // PR #51：开抢（批量）进行中，同平台单条不走日常路径——日常路径的
  // 按次登录会把开抢的常驻会话踢下线。改为入队挂起，等当前目标抢完，
  // 由批次间隙用同一常驻会话顺手订掉（见 handleBookBatch 的 serveInsert）。
  // 非开抢时段、异平台、平台不支持批量预热时，行为与此前完全一致。
  if (batchRunning && batchPlatform === platformName && typeof adapter.bookPrepared === 'function') {
    return enqueueBookInsert(platformName, slot, taskKey)
  }

  if (activeCount >= MAX_CONCURRENT) {
    return { success: false, message: 'Busy' }
  }

  // 合并 global + 平台配置（平台优先），让 global 里的默认值（如 HUMAN_DELAY_MIN/MAX）对预约生效
  const platformConfig = config.getMergedConfig(platformName)
  if (platformConfig.enabled === false) {
    return { success: false, message: `平台 ${platformName} 未启用` }
  }

  // 放号窗口内临时改用 RELEASE_REMINDER 里的操作停顿（放号瞬间抢场用）；平台 adapter 在 book() 里读这几个值
  const rr = platformConfig.RELEASE_REMINDER
  if (isReleaseWindow(rr)) {
    if (rr.HUMAN_DELAY_MIN != null) platformConfig.HUMAN_DELAY_MIN = Number(rr.HUMAN_DELAY_MIN)
    if (rr.HUMAN_DELAY_MAX != null) platformConfig.HUMAN_DELAY_MAX = Number(rr.HUMAN_DELAY_MAX)
    if (rr.HUMAN_INPUT_EXTRA_MS != null) platformConfig.HUMAN_INPUT_EXTRA_MS = Number(rr.HUMAN_INPUT_EXTRA_MS)
    // 演练（DRY_RUN）：窗口内注入，adapter 走到 Validate 即停、绝不提交
    if (rr.DRY_RUN === true) platformConfig.RELEASE_DRY_RUN = true
    // 抢场模式（2026-12-12 复盘）：单日查询不回退整期、单请求超时 10s、未开放原地重试
    platformConfig.RELEASE_GRAB = true
    console.log(`[booking-service] 放号窗口内 ${platformName}，操作停顿临时改为 ${platformConfig.HUMAN_DELAY_MIN}/${platformConfig.HUMAN_DELAY_MAX}ms${platformConfig.RELEASE_DRY_RUN ? '（演练 DRY_RUN，未提交）' : ''}`)
  }

  activeCount += 1
  activeTasks.set(taskKey, { platform: platformName, slot, startedAt: Date.now() })

  try {
    let result
    // 网络类失败（超时/断连/5xx）重试最多 2 次（每次重试都是全新 API 会话）；
    // 业务类失败（已被预约、未找到空闲时段等）立即返回，不重试。
    for (let attempt = 1; attempt <= 3; attempt++) {
      result = await adapter.book(slot, platformConfig)
      if (result.success) break
      // 提交结果不明且已核实未订上（noRetry）：整单重试有重复下单风险，
      // 不重试，交 monitor 尾部重试（选格阶段会以已被占收场，不会双订）
      if (result.noRetry || result.dryRun) break
      if (attempt < 3 && RETRYABLE_BOOKING_MESSAGE.test(String(result.message || ''))) {
        console.log(`[booking-service] 预约重试 ${attempt}/2（${platformName} ${slot.place} ${slot.date} ${slot.time}）：${result.message}`)
        await new Promise(r => setTimeout(r, 1000))
        continue
      }
      break
    }

    if (result.success) {
      const bookedSlots = await storage.getBookedSlots()
      const ucode = slot.ucode || `${slot.place}_${slot.court}_${slot.date}_${slot.time}`
      const exists = bookedSlots.some(s => s.uid === slot.uid || s.ucode === ucode)
      if (!exists) {
        const fee = result.fee || null
        bookedSlots.push({
          uid: slot.uid || ucode,
          ucode,
          platform: platformName,
          place: slot.place,
          court: slot.court,
          courts: slot.courts || null,
          date: slot.date,
          time: slot.time,
          dateDisplay: slot.dateDisplay || '',
          reminderEnabled: true,
          facilityFee: fee?.facility ?? null,
          lightingFee: fee?.lighting ?? null,
          totalFee: fee?.total ?? null,
          bookedAt: Date.now(),
          create: new Date().toLocaleString()
        })
        await storage.saveBookedSlots(bookedSlots)
      }
    }

    return result
  } catch (e) {
    return { success: false, message: e.message }
  } finally {
    activeCount -= 1
    activeTasks.delete(taskKey)
  }
}

// 放号窗口批量抢场（ADDITIVE）：monitor 一次发来全部锁定目标，单会话内按优先级
// 逐个抢（每批 1 个时段，一次申请只约一个；二合一申请全有全无，一个被抢整单作废）。仅在预热单会话存在时走本路径；
// 不存在时返回 noParkedSession，由 monitor 回退到常规并行路径。
// 不占并行池（单会话顺序抢）；同一时间只允许一个批量任务。
// 注意：批量调用可能耗时数分钟（逐批抢），HTTP 服务端超时已在 start() 里放宽。
async function handleBookBatch(body) {
  const { platform: platformName, slots } = body
  if (!platformName || !Array.isArray(slots) || slots.length === 0) {
    return { success: false, message: '缺少参数 platform 或 slots' }
  }
  if (batchRunning) {
    return { success: false, message: 'Duplicate' }
  }
  const adapter = loadPlatform(platformName)
  if (!adapter || typeof adapter.bookPrepared !== 'function') {
    return { success: false, message: `平台 ${platformName} 不支持批量预热抢场` }
  }
  // PR #32：借用常驻会话（不销毁）：批次结束在 finally 里 settle——保留
  // 保活供下一波复用，或按过期/已销毁分支收尾（见 ./parked-session）
  const parked = parkStore.borrow()
  if (!parked) {
    return { success: false, message: '预热会话不存在', noParkedSession: true }
  }
  if (parked.batchesServed > 0) {
    console.log('[放号] 开抢 复用预热会话（未重新登录）')
  }
  try {
    const platformConfig = config.getMergedConfig(platformName)
    if (platformConfig.enabled === false) {
      parkStore.destroyCurrent()
      return { success: false, message: `平台 ${platformName} 未启用` }
    }

    // 放号窗口内临时改用 RELEASE_REMINDER 里的操作停顿（与单时段路径相同）
    const rr = platformConfig.RELEASE_REMINDER
    if (isReleaseWindow(rr)) {
      if (rr.HUMAN_DELAY_MIN != null) platformConfig.HUMAN_DELAY_MIN = Number(rr.HUMAN_DELAY_MIN)
      if (rr.HUMAN_DELAY_MAX != null) platformConfig.HUMAN_DELAY_MAX = Number(rr.HUMAN_DELAY_MAX)
      if (rr.HUMAN_INPUT_EXTRA_MS != null) platformConfig.HUMAN_INPUT_EXTRA_MS = Number(rr.HUMAN_INPUT_EXTRA_MS)
      if (rr.DRY_RUN === true) platformConfig.RELEASE_DRY_RUN = true
      // 抢场模式（2026-12-12 复盘）：单日查询不回退整期、单请求超时 10s、未开放原地重试
      platformConfig.RELEASE_GRAB = true
      console.log(`[booking-service] 放号窗口内 ${platformName}，操作停顿临时改为 ${platformConfig.HUMAN_DELAY_MIN}/${platformConfig.HUMAN_DELAY_MAX}ms${platformConfig.RELEASE_DRY_RUN ? '（演练 DRY_RUN，未提交）' : ''}`)
    }

    batchRunning = true
    batchPlatform = platformName
    // PR #51：批次间隙插入服务——批量循环每批之间调用一次，取走插入
    // 队列队头一笔，用常驻会话（bookWithSession 由循环提供）订掉：
    // 成功落本地记录并把结果回给挂起的单条请求，同时把 uid/结果带回
    // 循环（同 uid 的待抢目标轮到时跳过记成功）；插入成败不影响批次。
    const serveInsert = async (bookWithSession) => {
      if (platformConfig.RELEASE_DRY_RUN) return null // 演练期间插入单条不真订，留队待批次后日常路径
      const entry = insertQueue.shift()
      if (!entry) return null
      const label = insertLabel(entry.slot, platformConfig)
      try {
        const r = await bookWithSession(entry.slot)
        if (r.success) {
          await appendBookedRecord(entry.platform, entry.slot, r.fee || null)
          console.log(`[放号] 插入单条 已订 ${label}`)
        } else {
          console.log(`[放号] 插入单条 失败 ${label} ${r.message || ''}`)
        }
        entry.settle({ success: !!r.success, message: r.message, fee: r.fee || null })
        return { uid: entry.slot.uid, success: !!r.success, message: r.message, fee: r.fee || null }
      } catch (e) {
        console.log(`[放号] 插入单条 失败 ${label} ${e.message}`)
        entry.settle({ success: false, message: e.message })
        return { uid: entry.slot.uid, success: false, message: e.message, fee: null }
      }
    }
    const result = await adapter.bookPrepared(parked, slots, platformConfig, { serveInsert })
    // 逐个记录成功的预约（与单时段路径相同的存储格式）
    const bookedSlots = await storage.getBookedSlots()
    let changed = false
    for (const r of result.results || []) {
      if (!r.success) continue
      const slot = r.slot
      const ucode = slot.ucode || `${slot.place}_${slot.court}_${slot.date}_${slot.time}`
      const exists = bookedSlots.some(s => s.uid === slot.uid || s.ucode === ucode)
      if (exists) continue
      const fee = r.fee || null
      bookedSlots.push({
        uid: slot.uid || ucode,
        ucode,
        platform: platformName,
        place: slot.place,
        court: slot.court,
        courts: slot.courts || null,
        date: slot.date,
        time: slot.time,
        dateDisplay: slot.dateDisplay || '',
        reminderEnabled: true,
        facilityFee: fee?.facility ?? null,
        lightingFee: fee?.lighting ?? null,
        totalFee: fee?.total ?? null,
        bookedAt: Date.now(),
        create: new Date().toLocaleString()
      })
      changed = true
    }
    if (changed) await storage.saveBookedSlots(bookedSlots)
    return result
  } catch (e) {
    return { success: false, message: e.message, results: slots.map(slot => ({ slot, success: false, message: e.message })) }
  } finally {
    batchRunning = false
    batchPlatform = null
    // 批次结束收尾（成功/失败/异常都走）：会话保留续命 / 过期销毁 /
    // 已被回退路径销毁时只清登记（见 ./parked-session settleAfterBatch）
    parkStore.settleAfterBatch(parked)
    // PR #51：插入队列里没轮到的单条在收尾时走日常路径订掉（不阻塞
    // 批次结果回传 monitor；drainInsertQueue 内部逐笔 settle 挂起请求）
    drainInsertQueue().catch(e => console.log('[booking-service] 插入单条收尾异常:', e.message))
  }
}

// 官网真取消（江户川/市川）：按 uid 定位本地记录 → 按记录 platform
// 分发到对应适配器的纯 HTTP 取消（按次登录、回读验证）→ 成功后把
// 本地记录一并移除（先备份，与同步对账同一套落盘习惯；江户川即使
// 本地移除失败，30 分钟内的官网同步也会按「官网已无此预约」对账删
// 掉；市川无官网同步，本地移除即唯一收尾）。bot 订的与官网订的
// （origin: site-sync）都是用户账号下的官网预约，一视同仁可取消。
// 与预订/预热/同步互斥（官网单点登录， concurrent 登录会互踢）：占用中
// 返回 409 让用户稍后再试。站点业务拒绝判 final，不重试。
const CANCELLABLE_PLATFORMS = new Set(['edogawa', 'ichikawa'])
async function handleCancelBooked(body) {
  const { uid } = body || {}
  if (!uid) return { status: 400, body: { success: false, message: '缺少 uid' } }
  const slots = await storage.getBookedSlots()
  const record = slots.find(s => matchBooked(s, uid))
  if (!record) {
    return { status: 404, body: { success: false, message: '未找到对应预约记录（可能已取消）' } }
  }
  if (!CANCELLABLE_PLATFORMS.has(record.platform)) {
    return { status: 400, body: { success: false, message: '该平台预约不支持在线取消' } }
  }
  if (activeCount > 0 || batchRunning || preparing || parkStore.current() || syncRunning || cancelRunning) {
    return { status: 409, body: { success: false, message: '预约/预热/同步进行中，请稍后再试' } }
  }
  const adapter = loadPlatform(record.platform)
  if (!adapter || typeof adapter.cancelReservation !== 'function') {
    return { status: 500, body: { success: false, message: `${record.platform} 适配器不可用` } }
  }
  cancelRunning = true
  try {
    const result = await adapter.cancelReservation(record)
    if (!result.success) {
      console.log(`[booking-cancel] 取消未成功（${record.place} ${record.court} ${record.date} ${record.time}）: ${result.message}`)
      return {
        status: result.kind === 'business' ? 422 : 500,
        body: { success: false, message: result.message, kind: result.kind || 'technical' }
      }
    }
    // 官网侧已确认（回读验证过 / 本就已无此预约）：移除本地记录
    const livePath = path.join(DATA_DIR, 'bookedSlots.json')
    if (fs.existsSync(livePath)) {
      fs.copyFileSync(livePath, path.join(DATA_DIR, `bookedSlots.json.bak-cancel-${Date.now()}`))
    }
    const latest = await storage.getBookedSlots()
    await storage.saveBookedSlots(latest.filter(s => s.uid !== record.uid))
    console.log(`[booking-cancel] 已取消并移除本地记录: ${record.place} ${record.court} ${record.date} ${record.time}${result.alreadyGone ? '（官网本已无此预约）' : ''}`)
    return { status: 200, body: { success: true, message: result.message, alreadyGone: !!result.alreadyGone } }
  } catch (e) {
    return { status: 500, body: { success: false, message: e.message, kind: 'technical' } }
  } finally {
    cancelRunning = false
  }
}

// ========================
// Router
// ========================
const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname

    // GET /status
    if (req.method === 'GET' && pathname === '/status') {
      const ps = parkStore.current()
      return json(res, {
        busy: activeCount > 0 || batchRunning, activeCount,
        currentTasks: [...activeTasks.values()].map(t => ({ platform: t.platform, place: t.slot?.place, date: t.slot?.date, time: t.slot?.time })),
        parkedCount: ps ? 1 : 0,
        parkedSession: ps ? { loginVerified: ps.loginVerified ?? null, preparedAt: ps.preparedAt, timeUrl: ps.timeUrl || null, parkedTarget: ps.parkedTarget || null, expireAt: ps.expireAt, batchesServed: ps.batchesServed } : null,
        batchRunning,
        cancelRunning,
        insertQueueSize: insertQueue.size(),
        lastSync
      })
    }

    // POST /api/book
    if (req.method === 'POST' && pathname === '/api/book') {
      const body = await parseBody(req)
      // 批量调用（放号窗口：单会话顺序抢）：slots 数组；否则单时段常规路径
      if (Array.isArray(body.slots)) {
        const result = await handleBookBatch(body)
        const status = result.success ? 200 : (result.message === 'Duplicate' ? 409 : 500)
        return json(res, result, status)
      }
      const result = await handleBook(body)
      const status = result.success ? 200 : (result.message === 'Busy' || result.message === 'Duplicate' ? 409 : 500)
      return json(res, result, status)
    }

    // POST /api/book/prepare（放号窗口预热：先登录+常驻时间选择页）
    if (req.method === 'POST' && pathname === '/api/book/prepare') {
      const body = await parseBody(req)
      const result = await handlePrepare(body)
      const status = result.success ? 200 : (result.message === 'Duplicate' ? 409 : 500)
      return json(res, result, status)
    }

    // GET /api/booked
    if (req.method === 'GET' && pathname === '/api/booked') {
      const slots = await storage.getBookedSlots()
      return json(res, { slots })
    }

    // GET /api/booked/schedule
    if (req.method === 'GET' && pathname === '/api/booked/schedule') {
      const all = await storage.getBookedSlots()
      const future = getFutureSlots(all).sort((a, b) => {
        const ta = parseSlotStartDateTimeSafe(a)?.getTime() ?? Infinity
        const tb = parseSlotStartDateTimeSafe(b)?.getTime() ?? Infinity
        return ta - tb
      })
      return json(res, { slots: future })
    }

    // POST /api/booked/disable-reminder
    if (req.method === 'POST' && pathname === '/api/booked/disable-reminder') {
      const { uid } = await parseBody(req)
      if (!uid) return json(res, { success: false, message: '缺少 uid' }, 400)
      const slots = await storage.getBookedSlots()
      let found = false
      let foundUcode = null
      const updated = slots.map(s => {
        if (matchBooked(s, uid)) {
          found = true
          foundUcode = s.ucode || s.uid
          return { ...s, reminderEnabled: false }
        }
        return s
      })
      if (!found) return json(res, { success: false, message: '未找到' }, 404)
      await storage.saveBookedSlots(updated)
      return json(res, { success: true, ucode: foundUcode })
    }

    // POST /api/booked/toggle-reminder
    if (req.method === 'POST' && pathname === '/api/booked/toggle-reminder') {
      const { uid } = await parseBody(req)
      if (!uid) return json(res, { success: false, message: '缺少 uid' }, 400)
      const slots = await storage.getBookedSlots()
      let found = false
      let newState = false
      const updated = slots.map(s => {
        if (matchBooked(s, uid)) {
          found = true
          newState = s.reminderEnabled === false
          return { ...s, reminderEnabled: newState }
        }
        return s
      })
      if (!found) return json(res, { success: false, message: '未找到' }, 404)
      await storage.saveBookedSlots(updated)
      return json(res, { success: true, reminderEnabled: newState })
    }

    // POST /api/booked/cancel（官网真取消，江户川/市川：回读验证后同步移除本地记录）
    if (req.method === 'POST' && pathname === '/api/booked/cancel') {
      const body = await parseBody(req)
      const result = await handleCancelBooked(body)
      return json(res, result.body, result.status)
    }

    // POST /api/booked/sync（手动触发官网预约同步对账）
    if (req.method === 'POST' && pathname === '/api/booked/sync') {
      const result = await runBookingSync('manual')
      return json(res, result, result.success ? 200 : 500)
    }

    // POST /api/config/reload（配置热同步：从 Monitor 重拉配置并生效；失败保留现有配置并如实返回）
    if (req.method === 'POST' && pathname === '/api/config/reload') {
      const result = await reloadConfig()
      return json(res, result, result.success ? 200 : 500)
    }

    // DELETE /api/booked/:uid
    if (req.method === 'DELETE' && pathname.startsWith('/api/booked/')) {
      const uid = decodeURIComponent(pathname.replace('/api/booked/', ''))
      if (!uid) return json(res, { success: false, message: '缺少 uid' }, 400)
      const slots = await storage.getBookedSlots()
      const filtered = slots.filter(s => !matchBooked(s, uid))
      if (filtered.length === slots.length) {
        return json(res, { success: false, message: '未找到' }, 404)
      }
      await storage.saveBookedSlots(filtered)
      return json(res, { success: true })
    }

    // 向后兼容旧路径 /book
    if (req.method === 'POST' && pathname === '/book') {
      const body = await parseBody(req)
      const result = await handleBook(body)
      const status = result.success ? 200 : (result.message === 'Busy' || result.message === 'Duplicate' ? 409 : 500)
      return json(res, result, status)
    }

    json(res, { success: false, message: 'Not found' }, 404)
  } catch (e) {
    json(res, { success: false, message: e.message }, 400)
  }
})

async function start() {
  await loadConfig()
  // 批量顺序抢一次调用可能耗时数分钟（逐批抢）：放宽 HTTP 服务端超时
  // （Node 默认 requestTimeout 300s；12:30 截止的整轮 11:59 起最长约 31 分钟，
  // 与 monitor 侧批量调用超时同为 40 分钟，两边对齐）。
  server.requestTimeout = 40 * 60 * 1000
  server.headersTimeout = 120 * 1000
  server.listen(PORT, () => {
    console.log(`[booking-service] 启动于 http://localhost:${PORT}`)
  })
  // 官网预约同步：启动 1 分钟后先跑一轮，之后每 SYNC_INTERVAL 一轮
  setTimeout(() => { runBookingSync('startup').catch(() => {}) }, 60 * 1000)
  setInterval(() => { runBookingSync('interval').catch(() => {}) }, SYNC_INTERVAL_MS)
}

start().catch(e => {
  console.error('[booking-service] 启动失败:', e)
  process.exit(1)
})
