/**
 * Monitor Service
 *
 * 定时扫描服务
 * - 使用 platform adapter 获取空位
 * - 使用 core 进行过滤、比较
 * - 有变化时通过 Telegram 推送通知
 * - AUTO_BOOK 时调用 booking-service HTTP API
 *
 * HTTP API:
 *   GET  /api/status
 *   POST /api/run           body: { platforms?: string[], statusMessage?: { chatId, messageId }, silent?: boolean }（省略 platforms 则全平台；即时推送当前空位、不重扫；silent=true 为订后静默重扫，零推送）
 *   POST /api/pause
 *   POST /api/resume
 *   GET  /api/places
 *   POST /api/places/toggle   { platform, place }
 *   GET  /api/stats
 *   GET  /api/log?n=50
 *   GET  /api/slot/:ucode
 *   POST /api/slot/register  { slots }（登记余段等临时 slot 进 ephemeralSlots，供 /api/slot 反查）
 *   GET  /api/schedule-status
 *   POST /api/persistent/toggle  { id }（id 为完整 ucode 或 slotToken，开关持续推送：周末/祝日 + 平日 19 点）
 *   POST /api/push/toggle-batch  { id }（翻转一批空位的持续推送开关，推送消息上一键按钮用）
 *   GET  /api/persistent         当前持续推送登记
 *   GET  /api/delayed-auto-book  当前延迟自动预约观望登记（发现空位先观望，还在才抢）
 *   GET  /api/release/targets        放号指定名单 + 候选池状态（PR #34）
 *   POST /api/release/targets        { slot } 添加一条指定
 *   POST /api/release/targets/toggle { id }（ucode 或 slotToken，Telegram 🎯 按钮转发）
 *   POST /api/release/targets/remove { id }（ucode 或 slotToken，名单视图单条移除，PR #50）
 *   POST /api/release/targets/clear  清空指定名单（移入存档）
 *   DELETE /api/release/targets/:ucode 移除一条指定（移入存档）
 *   GET  /api/release/targets/archive[?month=YYYY-MM] 移出存档
 *   POST /api/release/pool           { platform?, push? } 手动生成候选池并推送（诊断用，PR #40 起 Telegram 不再走这里）
 *   POST /api/release/pool/view      { platform? } 即时查看已存候选池并推送（池子由定时扫描自动刷新，PR #40）
 *
 * 自身不执行任何 Playwright 预约操作
 * 不处理 Telegram 用户交互（由 telegram-bot 处理）
 */
// 日志时间戳前缀（PR #30，PR #31 瘦身为 [MM.DD HH:mm:ss]）：必须最先装——pm2 文件日志每行带
require('@tennis-bot/utils/log-timestamp').installLogTimestamps()
require('@tennis-bot/config/loadEnv')()
const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const TelegramBot = require('node-telegram-bot-api')
const { loadPlatform } = require('@tennis-bot/platform')
const FileStorage = require('@tennis-bot/storage/file/FileStorage')
const ConfigManager = require('@tennis-bot/config')
const core = require('@tennis-bot/core')
const { formatSlotText, escapeMarkdown } = require('@tennis-bot/notifier')
const {
  createTrace, parseSlotStartDateTimeSafe, parseSlotDayKey, formatDateDisplayFromIso,
  isWeekendOrHoliday, slotToken,
  jstDateKey, jstParts, parseHHMM, normalizeReleaseReminder,
  isReleaseWindow, matchReleaseReminderMoment,
  parseTimeSafe, normalizeTimeRange, delayedGrabWaitMs, rainVerdictForWindow,
  parseTimeRangeMinutes, evaluateGrabGuard, filterCrossVenueOverlaps, isSuspiciousScanDrop, isPersistentPushEnabled,
  isSlotBooked, partitionSlotsByBookedRecords, isReleaseWeekendScanWindow, RELEASE_WEEKEND_SCAN_START_MIN,
  mergeScanBaseline, countWeekendUids
} = require('@tennis-bot/utils')
const { createTransitionTracker, formatDurationShort } = require('@tennis-bot/utils/log-timestamp')
const { fetchBearDayBlocks } = require('./tennisbear')
const { createManualRunStatusRegistry } = require('./manual-run-status')
const { createSilentRescanTracker } = require('./silent-rescan')
const { createLinkedSyncGate, isLinkedSyncBlocked, requestLinkedSync } = require('./linked-sync')
const { notifyBookingConfigReload } = require('./booking-notify')
const {
  ReleaseTargetStore, buildCandidatePool, sortDesignatedTargets, resolveDesignatedGrabList,
  judgeDesignatedSync, DesignatedAbsenceTracker,
  REASON_GRAB_OUTCOME, REASON_SYNC_REMOVE,
  RESULT_BOOKED, RESULT_TAKEN, RESULT_FAILED, RESULT_REVIEW_DROPPED, RESULT_TAKEN_PRE_WINDOW,
  RESULT_SKIPPED_CAP, countGrabSuccess, nextGrabWave
} = require('./release-targets')

const DATA_DIR = process.env.MONITOR_DATA_DIR || path.resolve(__dirname, '../../data')
const PORT = process.env.MONITOR_PORT || 3000
const BOOKING_HOST = process.env.BOOKING_HOST || 'http://localhost:4000'

const storage = new FileStorage(DATA_DIR)
const config = new ConfigManager(DATA_DIR)
config.load()

// 放号指定抢单（PR #34）：指定名单 + 候选池 + 移出存档，存 DATA_DIR 下的
// release-targets.json / release-targets-archive.json，重启不丢
const releaseTargetStore = new ReleaseTargetStore({ dir: DATA_DIR })

// 窗口前同步清理的缺席计数（PR #52）：内存态，重启清零（安全方向）
const designatedAbsenceTracker = new DesignatedAbsenceTracker()

// 订后静默重扫登记（PR #55）：每平台至多排一个，短时多次预约合并
const silentRescanTracker = createSilentRescanTracker()
const linkedSyncGate = createLinkedSyncGate()

// ========================
// Telegram Bot（仅发送，不 polling）
// Bot 延迟初始化，支持每个平台独立的 Bot Token
// 优先级: <PLATFORM>_BOT_TOKEN > BOT_TOKEN
// ========================
let _defaultBot = null

// Telegram 发送网络重试：api.telegram.org 偶发连接超时（EFATAL AggregateError
// ETIMEDOUT，polling_error 同源）会让连发消息（如候选池）中途抛错到用户面前。
// 只重试网络类错误 2 次（1s/3s 退避），业务错误（chat not found 等）原样抛。
function wrapSendRetry(bot) {
  if (!bot || bot._sendRetryWrapped) return bot
  bot._sendRetryWrapped = true
  const orig = bot.sendMessage.bind(bot)
  bot.sendMessage = async (...args) => {
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await orig(...args) } catch (e) {
        lastErr = e
        const code = e && (e.code || e.cause?.code)
        const net = code === 'EFATAL' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /AggregateError|ETIMEDOUT|ECONNRESET|socket hang up/i.test(String(e && e.message || ''))
        if (!net || attempt === 2) throw e
        console.log(`[telegram] 发送网络错误重试 ${attempt + 1}/2: ${e.message}`)
        await new Promise(r => setTimeout(r, attempt === 0 ? 1000 : 3000))
      }
    }
    throw lastErr
  }
  return bot
}

function getDefaultBot() {
  if (!process.env.BOT_TOKEN) return null
  if (!_defaultBot) {
    _defaultBot = wrapSendRetry(new TelegramBot(process.env.BOT_TOKEN, { polling: false }))
  }
  return _defaultBot
}

// ========================
// 状态
// ========================
let currentData = []           // 各平台 union（供 API/bot 读取）
let currentVersion = 0
let currentSlotMap = new Map()
let autoBookedDayKeys = new Set()   // 跨平台去重，保持全局
let autoBookedUIDs = new Set()      // 跨平台去重，保持全局
let logBuffer = []

// 每个平台独立的运行时状态；平台之间彻底隔离，平台内部用 scanning 防重叠
const runtime = {}
for (const name of config.getPlatformNames()) {
  runtime[name] = {
    timer: null,          // 本平台 scheduler timer（null = 未武装）
    scanning: false,      // 本平台扫描/auto-book 进行中（防同平台重叠）
    firstRun: true,       // 本平台是否首次扫描（PUSH_ON_INIT 按平台独立处理）
    autoBooking: false,   // 本平台 auto-book 进行中 → 只暂停本平台
    paused: false,        // 本平台暂停
    nextRunAt: null,
    rawCells: [],         // 本平台最近一次扫描合并前的原始小时格（按需重合并用）
    lastFullScanAt: 0,    // 最近一次「全量」扫描完成（合并落盘）的时刻（放号日 11:30 前刷基线判定用；周末限定扫描不算）
    lastSet: new Set(),   // 只含本平台的 uid（diff 基线）
    suspectDropStreak: 0  // 连续「结果暴跌」轮数：第 1 轮跳过不更新基线，第 2 轮起接受为真实变化
  }
}

// ========================
// 日志
// ========================
function getLogFile() {
  const date = new Date().toISOString().slice(0, 10)
  return path.join(DATA_DIR, '..', 'logs', `runtime-${date}.log`)
}

// 统一 24 小时制时间戳：YYYY-MM-DD HH:mm:ss
function formatLogTs(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// 耗时展示：ms → "6s" / "4m31s"
function formatDuration(ms) {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${String(s % 60).padStart(2, '0')}s`
}

function setupConsoleLogging() {
  if (console._log) return
  console._log = console.log
  console.log = (...args) => {
    const msg = `[${formatLogTs()}] ` +
      args.map(a => typeof a === 'object' ? JSON.stringify(a, null, 2) : a).join(' ')
    console._log(...args)
    logBuffer.push(msg)
    if (logBuffer.length > 200) logBuffer.shift()
    const logFile = getLogFile()
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    fs.appendFileSync(logFile, msg + '\n')
  }
}

function cleanOldLogs(days = 30) {
  const dir = path.resolve(DATA_DIR, '..', 'logs')
  if (!fs.existsSync(dir)) return
  const files = fs.readdirSync(dir)
  const now = Date.now()
  files.forEach(file => {
    const match = file.match(/runtime-(\d{4}-\d{2}-\d{2})\.log/)
    if (!match) return
    const fileDate = new Date(match[1]).getTime()
    if ((now - fileDate) / (1000 * 60 * 60 * 24) > days) {
      fs.unlinkSync(`${dir}/${file}`)
    }
  })
}

setupConsoleLogging()

// ========================
// Load saved state
// ========================
async function loadState() {
  autoBookedUIDs = await storage.getAutoBooked()

  // lastSet 支持两种格式：新 {platform:[uid,...]}；旧扁平 [uid,...]（一次性迁移为按平台分区）
  const raw = await storage.getLastSets()
  let partitioned = raw
  if (Array.isArray(raw)) {
    partitioned = {}
    for (const uid of raw) {
      const name = getPlatformNameByPlace(String(uid).split('_')[0])
      if (!name) continue
      if (!partitioned[name]) partitioned[name] = []
      partitioned[name].push(uid)
    }
    await storage.saveLastSets(partitioned)
    console.log(`[monitor] lastSet.json 已迁移为按平台格式: ${Object.keys(partitioned).join(', ') || '（空）'}`)
  }
  for (const name of config.getPlatformNames()) {
    runtime[name].lastSet = new Set(Array.isArray(partitioned?.[name]) ? partitioned[name] : [])
  }

  // 持续推送登记恢复（落盘含开/关状态）：先全量装回内存，启动后由
  // reconcileRestoredPersistentPush 与首轮扫描对账，失效的静默注销。
  const savedPersistent = await storage.getPersistentPush()
  let restored = 0
  for (const e of Array.isArray(savedPersistent) ? savedPersistent : []) {
    if (!e?.slot?.ucode || !e?.platform) continue
    persistentPush.set(e.slot.ucode, {
      slot: e.slot,
      platform: e.platform,
      nextPushAt: Number(e.nextPushAt) || 0,
      pushCount: Number(e.pushCount) || 0,
      enabled: e.enabled !== false
    })
    restored++
  }
  if (restored > 0) console.log(`[持续推送] 已从磁盘恢复登记 ${restored} 条（待首轮扫描对账）`)
}

// ========================
// 持久化 helpers
// ========================
function saveLastSets() {
  const map = {}
  for (const [name, st] of Object.entries(runtime)) {
    map[name] = [...st.lastSet]
  }
  storage.saveLastSets(map)
}

function saveAutoBooked() {
  storage.saveAutoBooked(autoBookedUIDs)
}

// 持续推送登记落盘：登记全量序列化（含 enabled 开/关状态），每次变更后调用
function savePersistentPush() {
  storage.savePersistentPush([...persistentPush.values()].map(e => ({
    slot: e.slot, platform: e.platform,
    nextPushAt: e.nextPushAt, pushCount: e.pushCount, enabled: e.enabled
  })))
}

// ========================
// 通知 — 支持每个平台独立的 Bot Token 和 Chat ID
// 环境变量命名规范:
//   <PLATFORM>_BOT_TOKEN  — 平台专属 Bot Token（可选，默认使用 BOT_TOKEN）
//   <PLATFORM>_CHAT_ID    — 平台专属 Chat ID （可选，默认使用 CHAT_ID）
// 例如: ICHIKAWA_BOT_TOKEN, ICHIKAWA_CHAT_ID
// ========================
const _platformBots = new Map()

function getPlatformBotToken(platformName) {
  const key = `${platformName.toUpperCase()}_BOT_TOKEN`
  return process.env[key] || null
}

function getPlatformChatId(platformName) {
  const key = `${platformName.toUpperCase()}_CHAT_ID`
  return process.env[key] || process.env.CHAT_ID || null
}

function getBotForPlatform(platformName) {
  const token = getPlatformBotToken(platformName)
  if (token) {
    if (_platformBots.has(token)) return _platformBots.get(token)
    const b = wrapSendRetry(new TelegramBot(token, { polling: false }))
    _platformBots.set(token, b)
    return b
  }
  return getDefaultBot()
}

function getPlatformConfig(place) {
  for (const name of config.getPlatformNames()) {
    const pc = config.getPlatform(name)
    if (pc.PLACE_MAP?.[place]) return pc
  }
  return {}
}

function getPlatformNameByPlace(place) {
  for (const name of config.getPlatformNames()) {
    const pc = config.getPlatform(name)
    if (pc.PLACE_MAP?.[place]) return name
  }
  return null
}

/**
 * 获取生效的扫描间隔（秒）：平台显式设置的 INTERVAL > global.INTERVAL > 45
 */
function getPlatformInterval(name) {
  return config.getEffective('INTERVAL', name) || 45
}

/**
 * 获取生效的最大随机抖动（秒）
 */
function getEffectiveJitter() {
  return config.getEffective('JITTER_MAX') || 45
}

// 激活平台：enabled && 有 TARGET_PLACE && adapter 可加载
function activePlatformNames() {
  return config.getPlatformNames().filter(name => {
    const pc = config.getPlatform(name)
    if (pc.enabled === false) return false
    if (!pc.TARGET_PLACE?.length) return false
    if (!loadPlatform(name)) return false
    return true
  })
}

function isRunning() {
  return Object.values(runtime).some(s => s.timer != null)
}

function isAutoBooking() {
  return Object.values(runtime).some(s => s.autoBooking)
}

// 展示用最小生效间隔（/api/status.interval 兼容字段）
function getEffectiveInterval() {
  const names = activePlatformNames()
  if (names.length === 0) return config.global.INTERVAL || 45
  return Math.min(...names.map(getPlatformInterval))
}

/**
 * 每平台独立 scheduler：递归 setTimeout（非 setInterval），同平台绝不重叠。
 * await scanPlatform → finally → schedulePlatform，扫描变慢也不会堆积任务。
 *
 * INTERVAL 语义 = 扫描完成后的等待间隔（完成锚定，2026-12-06 晚改定）：
 *   下一轮启动时间 = 本轮结束时间 + INTERVAL + 随机抖动
 *   （schedulePlatform 在每轮扫描收尾时调用，调用时刻即本轮结束）。
 * 此前为启动锚定（本轮启动 + INTERVAL + 抖动）：江户川一轮约 2 分 20 秒、
 * INTERVAL 240 时实际空转只剩约 2 分钟；改后空转回到完整的 INTERVAL。
 *
 * 不在这里打印心跳日志（每轮都打会刷屏），下次启动时间通过 /api/status.nextRunAt 查看。
 */
function schedulePlatform(name) {
  const st = runtime[name]
  if (!st || st.timer) return
  const baseMs = getPlatformInterval(name) * 1000
  const jitterMaxMs = getEffectiveJitter() * 1000
  const jitter = Math.floor(Math.random() * (jitterMaxMs + 1))
  const periodMs = baseMs + jitter
  const now = Date.now()
  st.nextRunAt = now + periodMs
  st.timer = setTimeout(() => {
    st.timer = null
    // 放号日静默窗口（11:45–12:10）：不启动新的常规扫描，只重新排期（不打断已在跑的扫描）
    if (isReleaseQuietWindow()) {
      if (!st.paused && !st.timer) schedulePlatform(name)
      return
    }
    // 定向扫描优先窗口（放号日扫描时刻–开放时刻、定向扫描未完成）：同样不启动
    // 新的常规扫描，给定向扫描让出扫描器；定向扫描完成后自动恢复
    if (isReleaseScanPriorityWindow(name)) {
      if (!st.paused && !st.timer) schedulePlatform(name)
      return
    }
    scanPlatform(name).finally(() => {
      // paused 防 /pause 之后又武装；!st.timer 防重复 timer
      if (!st.paused && !st.timer) schedulePlatform(name)
    })
  }, Math.max(st.nextRunAt - now, 0))
}

/**
 * 向指定平台发送"暂无可预约"提示（跳过没有 Bot Token 的平台）
 */
async function sendNoSlotsMessageFor(name) {
  const pc = config.getPlatform(name)
  if (pc.enabled === false) return
  const b = getBotForPlatform(name)
  const chatId = getPlatformChatId(name)
  if (!b || !chatId) return
  await b.sendMessage(
    chatId,
    `📭 *暂无可预约*\n━━━━━━━━━━━━━━\n可以稍后再试 /run`,
    { parse_mode: 'Markdown' }
  )
}

function groupSlotsByPlatform(slots) {
  const map = new Map()
  for (const s of slots) {
    const p = s.platform || 'default'
    if (!map.has(p)) map.set(p, [])
    map.get(p).push(s)
  }
  return map
}

// 场地优先级：PLACE_MAP.priority 越小越靠前（未配置按 999 排最后）
function placePriority(d) {
  const pc = getPlatformConfig(d.place)
  const p = pc.PLACE_MAP?.[d.place]?.priority
  return Number.isFinite(p) ? p : 999
}

function sortSlots(list) {
  return list.slice().sort((a, b) => {
    const pa = placePriority(a), pb = placePriority(b)
    if (pa !== pb) return pa - pb
    const ta = `${a.date || ''} ${a.start || a.time || ''}`
    const tb = `${b.date || ''} ${b.start || b.time || ''}`
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })
}

// 每条消息最多放的内联按钮数：避免 Telegram "reply markup is too long"
const MAX_INLINE_BUTTONS = 10

function placeMeta(place) {
  const pc = getPlatformConfig(place)
  return pc.PLACE_MAP?.[place] || {}
}
function placeShort(place) { return placeMeta(place).short || place }

// 场馆短名 + 面名拼接（PR #54 去重）：官网自带前缀形 court（西葛西テニスＥ面 /
// ランドテニスＣ面 / 水辺テニスＤ面）已自带场馆标识，再叠短名前缀会拼出
// 「西葛西西葛西テニスＥ面」「江户川ランドテニスＣ面」式乱码——court 已含
// テニス 或以短名/全名开头时直接用 court 本身；裸面名（Ｂ面等）才拼短名。
function formatPlaceCourt(place, court) {
  const s = placeShort(place)
  const c = String(court || '')
  if (!c) return s
  if (c.includes('テニス') || c.startsWith(s) || (place && c.startsWith(place))) return c
  return `${s}${c}`
}
function placeEmoji(place) { return placeMeta(place).emoji || '🎾' }

// "查看空位"按钮对应的推送快照：点击只显示本次推送的 slot，而不是场地当前全部空位
const pushSnapshots = new Map()
const PUSH_SNAPSHOT_TTL = 30 * 60 * 1000
function storePushSnapshot({ platform, place, slots, rawCells }) {
  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const now = Date.now()
  pushSnapshots.set(token, { platform, place, slots, rawCells: rawCells || [], ts: now })
  for (const [k, v] of pushSnapshots) {
    if (now - v.ts > PUSH_SNAPSHOT_TTL) pushSnapshots.delete(k)
  }
  return token
}

// 按临时阈值重合并出的 slot 不在 currentSlotMap 里，单独登记以便 /api/slot 反查到它完成预约
const ephemeralSlots = new Map()
const EPHEMERAL_SLOT_TTL = 30 * 60 * 1000
function registerEphemeralSlots(slots) {
  const now = Date.now()
  for (const d of slots) ephemeralSlots.set(d.ucode, { slot: d, ts: now })
  for (const [k, v] of ephemeralSlots) {
    if (now - v.ts > EPHEMERAL_SLOT_TTL) ephemeralSlots.delete(k)
  }
}

// 余段登记（日常预订覆盖校验失败后，booking 随失败结果带回的剩余可订时段）：
// 余段不在扫描基线（currentSlotMap）里，必须登记进 ephemeralSlots，按钮点击
// 时 /api/slot 才能反查到它（与 rematchPlaceSlots 的临时重合并 slot 同一通道，
// 不进 currentData/lastSet，不影响扫描 diff）。telegram-bot 经
// POST /api/slot/register 调用本函数；monitor 自己发起的预订直接调用。
// 返回实际登记数（无 ucode 的条目跳过）。
function registerRemainderSlots(slots) {
  const valid = (Array.isArray(slots) ? slots : []).filter(d => d && d.ucode)
  if (valid.length > 0) registerEphemeralSlots(valid)
  return valid.length
}

// 把余段带预约按钮推给用户（用户 2026-12-02 要求：只推不自动订，用户点了
// 才走既有 doBook 路径）。按钮/铃铛行为与普通空位推送完全一致
// （sendBookButtons：book 按钮 + 覆盖内空位的持续推送铃铛），不 special-case。
async function pushRemainderSlots(bot, chatId, remainders) {
  if (!bot || !chatId) return false
  const valid = (Array.isArray(remainders) ? remainders : []).filter(d => d && d.ucode)
  if (registerRemainderSlots(valid) === 0) return false
  await sendBookButtons(bot, chatId, valid,
    '↩️ *还有剩余时段可订*\n━━━━━━━━━━━━━━\n原时段有一部分已被订走、未提交。下面是剩下的可订时段，点按钮即可预约：')
  return true
}

// ========================
// 持续推送（周末/祝日空位）
// 场景：别人取消的周末/祝日空位只推一次的话，用户几小时后才看到时可能已被约走。
// 机制：周末/祝日新空位出现时自动登记为持续推送，每隔 PERSISTENT_PUSH_INTERVAL_MINUTES
// （默认 10 分钟，可 /set 修改）重推一次，直到空位消失、被约走、日期已过，或用户点铃铛关闭。
// 登记落盘持久化（data/persistentPush.json，用户 2026-12-10 定）：monitor 重启后在
// loadState 恢复登记，开/关状态一并保存——点铃铛或「🔕 关闭这批推送」关掉的条目
// 重启后保持关闭，不复活。启动后与首轮扫描对账：空位已消失/已开场的登记静默注销，
// 不推已经没了的空位；还在的按原节律恢复重推。
// 全局开关：PERSISTENT_PUSH_ENABLED（global 配置，/set global:PERSISTENT_PUSH_ENABLED false
// 关闭，平台配置同名 key 可单独覆盖）。全局开关写盘持久化，
// 重启/重新部署后依然生效。关闭时：不再新登记、已登记的不重推（登记保留，重新开启后恢复）。
// 已预订防重推：发送前查预订记录（fetchBookedSlotKeys），已订掉的注销不推；monitor 自身
// 预订成功时另走 cleanupAfterBooked 即时清理。手动按钮预订（telegram-bot 直连预订机）
// 靠发送前校验覆盖——预订记录在下单成功时即已落盘，下一 tick 必然先查后推。
// ========================
const persistentPush = new Map() // ucode -> { slot, platform, nextPushAt, pushCount, enabled }

function getPersistentIntervalMs(platform) {
  const min = Number(config.getEffective('PERSISTENT_PUSH_INTERVAL_MINUTES', platform))
  return (Number.isFinite(min) && min > 0 ? min : 10) * 60 * 1000
}

// 持续推送覆盖：周末/祝日全部 + 平日 19 点开始的时段（开始时间 19 点即算，如 19-21）。
function getSlotStartHour(d) {
  const raw = String(d.start ?? String(d.time || '').split(/[～~\-]/)[0] ?? '')
  const m = raw.match(/(\d{1,2})/)
  return m ? Number(m[1]) : null
}
function isPersistentPushEligible(d) {
  if (isWeekendOrHoliday(d)) return true
  return getSlotStartHour(d) === 19
}

// ========================
// 自动新增推送的平台时段分流（用户 2026-12-06 晚定；平日窗口同日晚改配置控制）
// ========================
// 自动 ✨ 推送太吵、太分散注意力：只推他真会订的时段，其余场次静默——
// 只是不发消息，基线/候选池/指定名单同步/联动同步/统计等内部状态照常处理
// （静默场次仍可经 /run 即时全量推送与候选池被看到）。
// 平日窗口按开始时间判定（与持续推送平日 19 点规则同口径），由平台配置控制：
//   ADDED_PUSH_WEEKDAY_FROM   开始时间下限（含），如 "17:00"
//   ADDED_PUSH_WEEKDAY_TO     开始时间上限（含），如 "21:00"
//   ADDED_PUSH_WEEKDAY_BEFORE 开始时间须早于该时刻（不含），如 "11:00"
// 三键逐键生效：平台没配的键回落到下面的内置默认（与最初写死的口径一字不差），
// 三键全不配且无内置默认的平台 = 平日全推。值写 "H:MM" 或直接写分钟数都行；
// 解析不出的值按未配置处理（回落默认，不因写错一个值就全静默）。
// 内置默认：江户川 17:00–21:00（含两端）；市川 11:00 之前（下午没空，上午偶尔可）。
// 与持续推送覆盖（周末/祝日 + 平日 19 点）是两套口径，互不影响、不要统一。
// 周末/祝日恒全推；开始时间解析不出时不静默（宁推勿漏）。
function getSlotStartMinutes(d) {
  const raw = String(d?.start ?? String(d?.time || '').split(/[～~\-]/)[0] ?? '')
  const m = raw.match(/(\d{1,2})(?::(\d{2}))?/)
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : null
}
const ADDED_PUSH_WEEKDAY_DEFAULTS = {
  edogawa: { from: 17 * 60, to: 21 * 60 },
  ichikawa: { before: 11 * 60 }
}
// 配置里的时刻值 → 当天分钟数："H:MM"/"H" 字符串或分钟数数字；解析不出返回 null
function parseClockToMinutes(v) {
  if (v == null || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const m = String(v).match(/(\d{1,2})(?::(\d{2}))?/)
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : null
}
// 平台平日窗口：逐键读 config.getEffective，缺键/坏值回落内置默认
function getAddedPushWeekdayWindow(platform) {
  const dflt = ADDED_PUSH_WEEKDAY_DEFAULTS[platform] || {}
  const pick = (key, fallback) => {
    const v = parseClockToMinutes(config.getEffective(key, platform))
    return v != null ? v : (fallback ?? null)
  }
  return {
    from: pick('ADDED_PUSH_WEEKDAY_FROM', dflt.from),
    to: pick('ADDED_PUSH_WEEKDAY_TO', dflt.to),
    before: pick('ADDED_PUSH_WEEKDAY_BEFORE', dflt.before)
  }
}
function isAddedPushAllowed(d) {
  if (isWeekendOrHoliday(d)) return true
  const start = getSlotStartMinutes(d)
  if (start == null) return true
  const w = getAddedPushWeekdayWindow(d.platform)
  if (w.from != null && start < w.from) return false
  if (w.to != null && start > w.to) return false
  if (w.before != null && start >= w.before) return false
  return true
}
// 新增推送名单分流：pushable 进 ✨ 推送，silenced 只记日志不发消息
function splitAddedForPush(slots) {
  const pushable = []
  const silenced = []
  for (const d of slots || []) (isAddedPushAllowed(d) ? pushable : silenced).push(d)
  return { pushable, silenced }
}

// ========================
// 「实际推给用户过」的场次登记（减少通知降噪，用户 2026-12-06 晚定）
// ========================
// 新增/全量推送经 sendTelegram 发出、持续推送经 checkPersistentPush 发出时
// 按 uid 登记；场次消失时只有登记过的才报 ⚠️ 已被预约——从未推过的场次
// （被新增分流静默的、静默重扫吸收进基线的）消失时同样静默，噪音不能换个
// 地方出现。只存内存：monitor 重启后登记清空，重启前推过、重启后消失的
// 场次不再报减少通知（宁静默勿误报，与降噪目的同向）。场次消失时随即注销。
const pushedSlotUids = new Set()
function markSlotsPushed(slots) {
  for (const d of slots || []) if (d && d.uid) pushedSlotUids.add(d.uid)
}
// 减少通知过滤：reported 才发 ⚠️ 已被预约，silenced 只记日志
function filterRemovedToPushed(removedList) {
  const reported = []
  const silenced = []
  for (const r of removedList || []) (pushedSlotUids.has(r.uid) ? reported : silenced).push(r)
  return { reported, silenced }
}

// 放号月 slot 在放号时刻前不可预约：只推一次（首推），不参与持续重推；
// 放号时刻一到自动恢复重推（登记保留，nextPushAt 已过期故下一轮即推）。
// 放号时刻 = 当月 RELEASE_REMINDER.DAY 日 OPEN_AT（江户川默认 12 日 12:00）。
function isPreReleaseSlot(slot, platformConfig, now = Date.now()) {
  const rr = normalizeReleaseReminder(platformConfig?.RELEASE_REMINDER)
  if (!rr) return false
  const open = parseHHMM(rr.openAt)
  if (!open) return false
  const p = jstParts(now)
  const releaseMs = Date.UTC(p.y, p.mo - 1, rr.day, open[0] - 9, open[1])
  if (now >= releaseMs) return false
  const m = String(slot?.date || '').match(/^(\d{4})-(\d{2})-/)
  if (!m) return false
  const slotYM = Number(m[1]) * 12 + Number(m[2])
  return slotYM > p.y * 12 + p.mo
}

function armPersistentPush(slot, platform) {
  if (!slot?.ucode || persistentPush.has(slot.ucode)) return false
  if (!isPersistentPushEnabled(config.getEffective('PERSISTENT_PUSH_ENABLED', platform))) return false
  persistentPush.set(slot.ucode, {
    slot, platform,
    nextPushAt: Date.now() + getPersistentIntervalMs(platform),
    pushCount: 0, enabled: true
  })
  console.log(`[持续推送] 登记 ${slot.platform || platform} ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time}`)
  savePersistentPush()
  return true
}

function removePersistentPushByUid(uid) {
  let changed = false
  for (const [ucode, entry] of persistentPush) {
    if (entry.slot.uid === uid) { persistentPush.delete(ucode); changed = true }
  }
  if (changed) savePersistentPush()
}

// 预订成功后的即时清理：注销该空位的持续推送/延迟抢登记，并把它摘出当前空位列表，
// 不等下一轮扫描刷新（江户川一轮扫描约 6 分钟，窗口内持续推送 tick 会以为它还在）。
// lastSet 不动：diff 语义保持原样，下一轮扫描自然以 removed 收尾。
function cleanupAfterBooked(slot) {
  if (!slot) return
  const persistentSizeBefore = persistentPush.size
  removePersistentPushByUid(slot.uid)
  if (slot.ucode) {
    persistentPush.delete(slot.ucode)
    delayedAutoBook.delete(slot.ucode)
    currentSlotMap.delete(slot.ucode)
  }
  if (persistentPush.size !== persistentSizeBefore) savePersistentPush()
  currentData = currentData.filter(s => s.uid !== slot.uid)
}

function resolvePersistentSlot(id) {
  let slot = currentSlotMap.get(id) || ephemeralSlots.get(id)?.slot
  if (slot) return slot
  for (const s of currentSlotMap.values()) {
    if (slotToken(s.ucode) === id) return s
  }
  for (const e of ephemeralSlots.values()) {
    if (slotToken(e.slot.ucode) === id) return e.slot
  }
  return null
}

// 铃铛开关：已登记则翻转 enabled；未登记则从当前空位新建为开启（周末/祝日 + 平日 19 点）。
// 返回 null 表示空位已过期；返回 { weekendHoliday: false } 表示不在持续推送覆盖内。
function togglePersistentPush(id) {
  let entry = persistentPush.get(id)
  if (!entry) {
    for (const [k, v] of persistentPush) {
      if (slotToken(v.slot.ucode) === id) { entry = v; break }
    }
  }
  if (entry) {
    entry.enabled = !entry.enabled
    if (entry.enabled) entry.nextPushAt = Date.now() + getPersistentIntervalMs(entry.platform)
    console.log(`[持续推送] ${entry.enabled ? '开启' : '关闭'} ${entry.slot.place} ${entry.slot.dateDisplay || entry.slot.date} ${entry.slot.time}`)
    savePersistentPush()
    return { enabled: entry.enabled, slot: entry.slot }
  }
  const slot = resolvePersistentSlot(id)
  if (!slot) return null
  if (!isPersistentPushEligible(slot)) return { enabled: false, slot, weekendHoliday: false }
  persistentPush.set(slot.ucode, {
    slot, platform: slot.platform,
    nextPushAt: Date.now() + getPersistentIntervalMs(slot.platform),
    pushCount: 0, enabled: true
  })
  console.log(`[持续推送] 开启 ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time}`)
  savePersistentPush()
  return { enabled: true, slot }
}

// 启动恢复对账（loadState 从磁盘恢复登记后、首轮扫描完成时调用一次）：
// 空位已不在当前集合（monitor 停机期间被订走/下架）或已开场的登记静默注销，
// 不推已经没了的空位；还在的保留（含关闭状态），由 tick 按原节律恢复重推。
// 恢复条目的 nextPushAt 若已过期（停机期间到点过），首个 tick 即按到期处理推一次。
function reconcileRestoredPersistentPush() {
  if (persistentPush.size === 0) return
  const now = Date.now()
  let dropped = 0
  for (const [ucode, entry] of persistentPush) {
    const current = currentSlotMap.get(ucode)
    if (!current) { persistentPush.delete(ucode); dropped++; continue }
    const start = parseSlotStartDateTimeSafe(current)
    if (start && start.getTime() < now) { persistentPush.delete(ucode); dropped++; continue }
    entry.slot = current
  }
  if (dropped > 0) savePersistentPush()
  console.log(`[持续推送] 恢复对账：注销失效 ${dropped} 条，保留 ${persistentPush.size} 条`)
}

// 每 60s 由定时器调用：到期的登记重推一次；空位已消失或日期已过则静默注销
// （被约走的空位仍由 removed 通知报一次，这里不再重复报）。
async function checkPersistentPush() {
  // 放号日静默窗口（11:45–12:10）：暂停持续推送（登记保留，窗口后下一轮继续）
  if (isReleaseQuietWindow()) return
  const now = Date.now()
  let persistentDirty = false // 本轮有注销/计数变更时末尾统一落盘
  const dueEntries = []
  for (const [ucode, entry] of persistentPush) {
    if (!entry.enabled) continue
    // 全局开关关闭的平台不重推（登记保留，重新开启后恢复，语义同暂停）
    if (!isPersistentPushEnabled(config.getEffective('PERSISTENT_PUSH_ENABLED', entry.platform))) continue
    // 暂停或停用的平台不重推（登记保留，恢复后下一轮再推，不会攒一堆补发）
    if (runtime[entry.platform]?.paused) continue
    if (config.getPlatform(entry.platform)?.enabled === false) continue
    const current = currentSlotMap.get(ucode)
    if (!current) { persistentPush.delete(ucode); persistentDirty = true; continue }
    const start = parseSlotStartDateTimeSafe(current)
    if (start && start.getTime() < now) { persistentPush.delete(ucode); persistentDirty = true; continue }
    if (now < entry.nextPushAt) continue
    entry.slot = current
    // 放号前只推一次：放号月 slot 在放号时刻前不重推（登记保留，放号后自动恢复）
    if (isPreReleaseSlot(current, config.getPlatform(entry.platform))) continue
    // 放号日周末限定窗口（11:30–12:30）：持续推送也只推周末/祝日，平日登记保留、窗口后恢复
    if (isReleaseWeekendOnlyScanWindow(entry.platform) && !isWeekendOrHoliday(current)) continue
    dueEntries.push({ ucode, entry, current })
  }
  // 已预订校验：到期要推的空位先查预订记录（bot 预订 + 手动同步的记录都在里面），
  // 已订掉的直接注销不推——旧逻辑只看扫描列表，预订成功到下一轮扫描刷新之间
  // （江户川约 6 分钟）会把自己刚订的空位又推回来（2026-11-26 谷河内 B面实测）。
  // 查询失败按失败安全处理：本轮不推，下一轮 tick 重试（登记与到期时间都保留）。
  if (dueEntries.length > 0) {
    let bookedKeys
    try {
      bookedKeys = await fetchBookedSlotKeys()
    } catch (e) {
      console.log(`[持续推送] 预订记录查询失败，本轮不推: ${e.message}`)
      if (persistentDirty) savePersistentPush()
      return
    }
    for (let i = dueEntries.length - 1; i >= 0; i--) {
      const { ucode, current } = dueEntries[i]
      if (isSlotBooked(current, bookedKeys)) {
        persistentPush.delete(ucode)
        persistentDirty = true
        console.log(`[持续推送] 已预订，注销 ${current.platform} ${current.place} ${current.dateDisplay || current.date} ${current.time}`)
        dueEntries.splice(i, 1)
      }
    }
  }
  const dueByPlatform = new Map()
  for (const { entry, current } of dueEntries) {
    if (!dueByPlatform.has(entry.platform)) dueByPlatform.set(entry.platform, [])
    dueByPlatform.get(entry.platform).push(current)
  }
  for (const [platform, slots] of dueByPlatform) {
    const botInstance = getBotForPlatform(platform)
    const chatId = getPlatformChatId(platform)
    if (!botInstance || !chatId) continue
    try {
      // 标题行固定文案（用户 2026-12-09 定）：不再用 header 空串——空串会让
      // sendBookButtons 回退到「第一条空位明细」作文字行，用户明确不要那种。
      await sendBookButtons(
        botInstance, chatId, sortWeekendOrHolidayFirst(slots),
        '✨ 有新场地定时推送'
      )
      await maybeSendPushToggle(botInstance, chatId, slots)
      // PR #58：发送侧补日志打点——重推发了完全不落日志时无从回溯/证实
      console.log(`[持续推送] ${platform} 重推 ${slots.length} 条`)
      for (const d of slots) {
        const entry = persistentPush.get(d.ucode)
        if (entry) { entry.pushCount += 1; entry.nextPushAt = Date.now() + getPersistentIntervalMs(platform); persistentDirty = true }
      }
    } catch (e) {
      console.log(`[持续推送] ${platform} 发送失败:`, e.message)
      for (const d of slots) {
        const entry = persistentPush.get(d.ucode)
        if (entry) { entry.nextPushAt = Date.now() + getPersistentIntervalMs(platform); persistentDirty = true }
      }
    }
  }
  if (persistentDirty) savePersistentPush()
}

// ========================
// 延迟自动预约（发现空位先观望，还在才抢）
// 场景（用户需求 2026-11-20）：周末/祝日空位刚出现时不立刻抢——先等一段观望期
// （默认 10–15 分钟，每个空位随机），观望结束时空位还在、且该时段不下雨，才自动预约。
// 给用户留出自己点预约的窗口，也滤掉刚放出又被秒收的抖动。
// 生效范围：平台配置 DELAYED_AUTO_BOOK=true 的平台（当前只有市川在配置里开启，
// /set ichikawa:DELAYED_AUTO_BOOK false 可关）；空位须为周末/祝日且通过该平台 AUTO_* 过滤。
// 下雨判定：Open-Meteo 小时预报（免 key），时段内任一小时降水概率 ≥ 阈值（默认 50%）
// 或降水量 > 0 即跳过并通知；预报未覆盖的远期日期（>16 天）按无雨信号处理、照常抢。
// 每天最多成功 1 个：与 AUTO_BOOK 共用 autoBookedDayKeys / autoBookedUIDs 去重。
// 状态只存内存：monitor 重启后登记会丢，但 tick 每分钟从 currentSlotMap 重新登记
// 符合条件的空位（重新等一轮观望期），不会永久失效。
// ========================
const delayedAutoBook = new Map() // ucode -> { slot, platform, firstSeenAt, grabAt }
let delayedGrabRunning = false
let weatherCache = { at: 0, key: '', hourly: null }

function getDelayedAutoBookSettings(platform) {
  const num = (key, dflt) => {
    const v = Number(config.getEffective(key, platform))
    return Number.isFinite(v) && v > 0 ? v : dflt
  }
  return {
    waitMinMinutes: num('DELAYED_AUTO_BOOK_WAIT_MIN_MINUTES', 10),
    waitMaxMinutes: num('DELAYED_AUTO_BOOK_WAIT_MAX_MINUTES', 15),
    rainProbMax: num('DELAYED_AUTO_BOOK_RAIN_PROB_MAX', 50),
    lat: num('DELAYED_AUTO_BOOK_LAT', 35.72),
    lon: num('DELAYED_AUTO_BOOK_LON', 140.11)
  }
}

function isDelayedAutoBookEligible(slot, platformConfig) {
  if (!slot || platformConfig?.DELAYED_AUTO_BOOK !== true) return false
  if (!isWeekendOrHoliday(slot)) return false
  if (core.filterSlotsAuto([slot], platformConfig).length === 0) return false
  const start = parseSlotStartDateTimeSafe(slot)
  if (!start || start.getTime() <= Date.now()) return false
  if (autoBookedUIDs.has(slot.uid)) return false
  // 不再按「当天已自动约过」一刀切排除：是否可抢由到期时的行程守卫判定
  // （当天的预约记录会作为时间块进入守卫，续场可放行、不相连的第二场拦截）
  return true
}

function armDelayedAutoBook(slot, platform) {
  if (!slot?.ucode || delayedAutoBook.has(slot.ucode)) return false
  const s = getDelayedAutoBookSettings(platform)
  const waitMs = delayedGrabWaitMs(s.waitMinMinutes, s.waitMaxMinutes)
  delayedAutoBook.set(slot.ucode, { slot, platform, firstSeenAt: Date.now(), grabAt: Date.now() + waitMs })
  console.log(`[延迟自动抢] 登记 ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time}，观望 ${(waitMs / 60000).toFixed(1)} 分钟`)
  return true
}

// Open-Meteo 小时预报（免 key），10 分钟缓存；失败抛错（调用方本轮跳过、不抢）
async function fetchWeatherHourly(lat, lon) {
  const key = `${lat},${lon}`
  if (weatherCache.hourly && weatherCache.key === key && Date.now() - weatherCache.at < 10 * 60 * 1000) {
    return weatherCache.hourly
  }
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=precipitation,precipitation_probability&forecast_days=16&timezone=Asia%2FTokyo`
  const hourly = await new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 10000 }, res => {
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data)
          if (res.statusCode !== 200 || !Array.isArray(parsed?.hourly?.time)) {
            return reject(new Error(`天气接口异常 ${res.statusCode}`))
          }
          resolve(parsed.hourly)
        } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('天气接口超时（10s）')))
    req.on('error', reject)
  })
  weatherCache = { at: Date.now(), key, hourly }
  return hourly
}

function httpGetJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(url, { timeout: timeoutMs }, res => {
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { reject(new Error(`JSON 解析失败: ${url}`)) }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`请求超时: ${url}`)))
    req.on('error', reject)
  })
}

// 行程守卫的「bot 预约」时间块：经 booking-service 的 GET /api/booked 取全部预约记录
// （含已结束的当天早场次——/api/booked/schedule 只给未来场次，会漏掉早场次），
// 按天过滤后转成时间块。任何失败都抛错，调用方按「查不到就不抢」处理。
async function fetchBookedDayBlocks(dayKey) {
  const json = await httpGetJson(`${BOOKING_HOST}/api/booked`)
  if (!json || !Array.isArray(json.slots)) throw new Error('预订记录接口返回异常')
  const blocks = []
  for (const rec of json.slots) {
    if (parseSlotDayKey(rec) !== dayKey) continue
    const range = parseTimeRangeMinutes(rec.time)
    if (!range) continue
    blocks.push({ start: range.start, end: range.end, venue: rec.place || '', source: 'booked' })
  }
  return blocks.sort((a, b) => a.start - b.start)
}

// 指定多天的「bot 预约」时间块（放号目标重叠过滤用）：一次拉全量预订记录
// （含官网同步进来的 origin: 'site-sync'——放号路径要查的正是这个全集），
// 只保留 dayKeys 命中的天，块上带 dayKey。任何失败都抛错，调用方按 fail-safe 处理。
async function fetchBookedBlocksForDays(dayKeys) {
  const wanted = new Set(dayKeys || [])
  if (wanted.size === 0) return []
  const json = await httpGetJson(`${BOOKING_HOST}/api/booked`)
  if (!json || !Array.isArray(json.slots)) throw new Error('预订记录接口返回异常')
  const blocks = []
  for (const rec of json.slots) {
    const dayKey = parseSlotDayKey(rec)
    if (!dayKey || !wanted.has(dayKey)) continue
    const range = parseTimeRangeMinutes(rec.time)
    if (!range) continue
    blocks.push({ dayKey, start: range.start, end: range.end, venue: rec.place || '', source: 'booked' })
  }
  return blocks.sort((a, b) => (a.dayKey < b.dayKey ? -1 : a.dayKey > b.dayKey ? 1 : a.start - b.start))
}

// 放号目标锁定后的一层过滤：剔除与已有预订「同日、时间重叠、场地不同」的候选
// （判定口径见 utils.filterCrossVenueOverlaps：跨场地另行申请必被官网拒；
// 同场地重叠是用户一次申请选两面的合法用法，保留）。
// 取预订失败 → 全部保留、只记日志（fail-safe：宁可开抢时被官网拒，
// 也不能因为查不到就把放号清单清空）。
async function applyReleaseBookedOverlapFilter(name, targets) {
  if (!Array.isArray(targets) || targets.length === 0) return targets
  const dayKeys = [...new Set(targets.map(t => parseSlotDayKey(t)).filter(Boolean))]
  let blocks
  try {
    blocks = await fetchBookedBlocksForDays(dayKeys)
  } catch (e) {
    console.log(`[放号抢] ${name} 已有预订拉取失败，跳过跨场地重叠过滤（保留全部 ${targets.length} 个目标）: ${e.message}`)
    return targets
  }
  const { kept, dropped } = filterCrossVenueOverlaps(targets, blocks)
  for (const { target, hit } of dropped) {
    console.log(`[放号抢] ${name} 剔除跨场地重叠目标 ${target.dateDisplay || target.date} ${target.time} ${target.place}（与已有预订 ${hit.venue} ${fmtMinutes(hit.start)}-${fmtMinutes(hit.end)} 重叠）`)
  }
  if (dropped.length > 0) {
    console.log(`[放号抢] ${name} 跨场地重叠过滤：剔除 ${dropped.length} 个，保留 ${kept.length} 个`)
  }
  return kept
}

// 全部预订记录的 uid+ucode 集合（持续推送的已预订校验用）。任何失败都抛错，
// 调用方按「查不到就不推」处理（见 checkPersistentPush）。
async function fetchBookedSlotKeys() {
  const json = await httpGetJson(`${BOOKING_HOST}/api/booked`)
  if (!json || !Array.isArray(json.slots)) throw new Error('预订记录接口返回异常')
  const keys = new Set()
  for (const rec of json.slots) {
    if (rec.uid) keys.add(rec.uid)
    if (rec.ucode) keys.add(rec.ucode)
  }
  return keys
}

// /run 即时视图的已预订剔除（2026-12-10 用户实测）：手动按钮预订走 telegram-bot
// 直连预订机，不经过 monitor，cleanupAfterBooked 覆盖不到；订后静默重扫又要等
// 一整轮扫描（江户川约 2 分钟，忙时还排队），这段时间 /run 把刚订掉的空位
// 当现势原样推出（12:52 订成 E/F 两面，12:54 /run 仍在列，12:56 重扫才消失）。
// 预订记录在下单成功时即已落盘，所以在即时推送合成处直接拿预订记录过滤：
// 命中（口径见 utils.partitionSlotsByBookedRecords）的空位不仅本轮不推，还仿
// cleanupAfterBooked 从 currentSlotMap/currentData 摘除（lastSet 不动，下一轮
// 扫描自然以 removed 收尾；取消预订后空位由后续扫描自然回填，不做即时恢复）。
// 拉取失败 fail-safe：保持现势原样推送，只记一行日志——宁可短时多推一条旧
// 空位，也不能因接口异常把整表误杀。
async function evictBookedFromRunSlots(slots, platformName) {
  if (!slots.length) return slots
  let records
  try {
    // 短超时：/run 是秒回路径，booking 内网正常毫秒级返回；异常时宁可 fail-safe
    // 原样推，也不要被默认 15s 超时拖住。
    const json = await httpGetJson(`${BOOKING_HOST}/api/booked`, 5000)
    if (!json || !Array.isArray(json.slots)) throw new Error('预订记录接口返回异常')
    records = json.slots
  } catch (e) {
    console.log(`[手动] ${platformName} 预订记录拉取失败，即时推送保持现势: ${e.message}`)
    return slots
  }
  const { kept, booked } = partitionSlotsByBookedRecords(slots, records)
  if (booked.length > 0) {
    const bookedUids = new Set(booked.map(s => s.uid))
    for (const s of booked) {
      if (s.ucode) currentSlotMap.delete(s.ucode)
    }
    currentData = currentData.filter(s => !bookedUids.has(s.uid))
    console.log(`[手动] ${platformName} 即时剔除已预订空位 ${booked.length} 个：${booked.map(s => `${formatPlaceCourt(s.place, s.court)} ${s.dateDisplay || s.date} ${s.time}`).join('、')}`)
  }
  return kept
}

function fmtMinutes(min) {
  return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`
}

async function checkDelayedAutoBook() {
  if (delayedGrabRunning) return
  const now = Date.now()
  // 1) 观望登记：从当前空位里登记符合条件的（monitor 重启后也能自动恢复登记）
  for (const slot of currentSlotMap.values()) {
    if (isDelayedAutoBookEligible(slot, config.getPlatform(slot.platform))) {
      armDelayedAutoBook(slot, slot.platform)
    }
  }
  // 2) 清理：功能已关 / 空位消失 / 时段已开始 / 该时段已自动约过 → 注销
  for (const [ucode, entry] of delayedAutoBook) {
    if (config.getPlatform(entry.platform)?.DELAYED_AUTO_BOOK !== true) { delayedAutoBook.delete(ucode); continue }
    const current = currentSlotMap.get(ucode)
    if (!current) { delayedAutoBook.delete(ucode); continue }
    entry.slot = current
    const start = parseSlotStartDateTimeSafe(current)
    if (!start || start.getTime() <= now) { delayedAutoBook.delete(ucode); continue }
    if (autoBookedUIDs.has(current.uid)) {
      delayedAutoBook.delete(ucode)
    }
  }
  // 3) 观望到期：按平台分组处理
  const dueByPlatform = new Map()
  for (const entry of delayedAutoBook.values()) {
    if (now < entry.grabAt) continue
    if (!dueByPlatform.has(entry.platform)) dueByPlatform.set(entry.platform, [])
    dueByPlatform.get(entry.platform).push(entry)
  }
  for (const [platform, entries] of dueByPlatform) {
    const st = runtime[platform]
    const platformConfig = config.getPlatform(platform)
    if (!st || st.paused || platformConfig?.enabled === false || platformConfig?.DELAYED_AUTO_BOOK !== true) continue
    if (st.scanning || st.autoBooking) continue // 本轮跳过，登记保留，下一分钟再试
    entries.sort((a, b) => (parseSlotStartDateTimeSafe(a.slot)?.getTime() || 0) - (parseSlotStartDateTimeSafe(b.slot)?.getTime() || 0))
    delayedGrabRunning = true
    st.autoBooking = true
    try {
      const settings = getDelayedAutoBookSettings(platform)
      const bot = getBotForPlatform(platform)
      const chat = getPlatformChatId(platform)
      let hourly = null
      let weatherState = 'pending' // pending | ok | failed
      const failures = []
      const guardSkips = []
      const guardByDay = new Map() // dayKey -> { blocks } | { error }
      const guardFetchDay = async (dayKey) => {
        if (!dayKey) return { error: new Error('时段日期解析失败') }
        if (guardByDay.has(dayKey)) return guardByDay.get(dayKey)
        let g
        try {
          const [booked, bear] = await Promise.all([fetchBookedDayBlocks(dayKey), fetchBearDayBlocks(dayKey)])
          g = { blocks: [...booked, ...bear].sort((a, b) => a.start - b.start) }
        } catch (e) {
          g = { error: e }
        }
        guardByDay.set(dayKey, g)
        return g
      }
      for (const entry of entries) {
        const slot = entry.slot
        const start = parseSlotStartDateTimeSafe(slot)
        if (!start) { delayedAutoBook.delete(slot.ucode); continue }
        // 开场不足 10 分钟：赶路来不及，放弃（只记日志，不通知）
        if (start.getTime() - Date.now() < 10 * 60 * 1000) {
          console.log(`[延迟自动抢] ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time} 开场不足 10 分钟，放弃`)
          delayedAutoBook.delete(slot.ucode)
          continue
        }
        // 行程守卫：当天已有不相连的网球安排 → 跳过并通知；行程查不到 → 本轮跳过（登记保留，下一分钟重试）
        const guard = await guardFetchDay(parseSlotDayKey(slot))
        if (guard.error) {
          console.log(`[延迟自动抢] 行程检查失败，本轮跳过: ${guard.error.message}`)
          break
        }
        const slotRange = parseTimeRangeMinutes(slot.time)
        const slotDayKey = parseSlotDayKey(slot)
        const nowParts = jstParts()
        const nowMin = slotDayKey === jstDateKey() ? nowParts.h * 60 + nowParts.mi : null
        const guardVerdict = evaluateGrabGuard(
          { start: slotRange?.start, end: slotRange?.end, venue: slot.place },
          guard.blocks,
          { nowMin }
        )
        if (!guardVerdict.allow) {
          const why = guardVerdict.reason === 'extension-too-late'
            ? '续场已过决定时限（须在行程开始前且距续场开场 2 小时以上）'
            : guardVerdict.reason === 'too-late'
              ? '发现太晚（距开场不足 1 小时）'
              : '当天已有不相连安排'
          console.log(`[延迟自动抢] 跳过（${why}）${slot.place} ${slot.dateDisplay || slot.date} ${slot.time}`)
          delayedAutoBook.delete(slot.ucode)
          guardSkips.push({ slot, blocks: guard.blocks, reason: guardVerdict.reason })
          continue
        }
        if (guardVerdict.reason === 'extension') {
          console.log(`[延迟自动抢] ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time} 与已有安排相接（续场），放行`)
        }
        // 天气：本轮只取一次；取不到 → 本轮剩余全部跳过（登记保留，下一分钟重试）
        if (weatherState === 'pending') {
          try {
            hourly = await fetchWeatherHourly(settings.lat, settings.lon)
            weatherState = 'ok'
          } catch (e) {
            weatherState = 'failed'
            console.log(`[延迟自动抢] 天气获取失败，本轮跳过: ${e.message}`)
          }
        }
        if (weatherState === 'failed') break
        const [startHour] = parseTimeSafe(String(slot.time))
        const endHourRaw = Number(normalizeTimeRange(slot.time).split('-')[1])
        const endHour = Number.isFinite(endHourRaw) && endHourRaw > startHour ? endHourRaw : startHour + 2
        const verdict = rainVerdictForWindow(hourly, parseSlotDayKey(slot), startHour, endHour, settings.rainProbMax)
        if (verdict.known && verdict.rain) {
          console.log(`[延迟自动抢] ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time} 判为下雨（最高降水概率 ${verdict.maxProb}%），跳过`)
          delayedAutoBook.delete(slot.ucode)
          if (bot && chat) {
            await bot.sendMessage(chat,
              `🌧 *延迟自动抢跳过（可能下雨）*\n━━━━━━━━━━━━━━\n` +
              formatSlotText(slot, getPlatformConfig(slot.place), { showBike: true, style: 'detail' }) +
              (verdict.maxProb != null ? `\n\n该时段最高降水概率 ${verdict.maxProb}%` : ''),
              { parse_mode: 'Markdown' }).catch(() => {})
          }
          continue
        }
        let result
        try {
          result = await callBookingService(slot, platform)
        } catch (e) {
          result = { success: false, message: e.message }
        }
        delayedAutoBook.delete(slot.ucode)
        if (result.success) {
          autoBookedUIDs.add(slot.uid)
          const dayKey = parseSlotDayKey(slot)
          if (dayKey) autoBookedDayKeys.add(dayKey)
          saveAutoBooked()
          cleanupAfterBooked(slot)
          console.log(`[延迟自动抢] 成功 ${slot.place} ${slot.dateDisplay || slot.date} ${slot.time}`)
          if (bot && chat) {
            const booked = result.fee?.total != null ? { ...slot, totalFee: result.fee.total } : slot
            await bot.sendMessage(chat,
              `🎉 *延迟自动预约成功！*\n━━━━━━━━━━━━━━\n` +
              formatSlotText(booked, getPlatformConfig(slot.place), { showBike: true, showFee: true, style: 'detail' }),
              { parse_mode: 'Markdown' }).catch(() => {})
          }
          // 预约成功后静默重扫本平台（PR #55：只刷数据、不再全量推送）
          setTimeout(() => { void requestSilentRescan(platform) }, 1000)
          break // 本轮先停；同日其余登记下一轮由行程守卫判定（续场放行、不相连拦截）
        }
        // 覆盖校验失败带回的余段：登记并带预约按钮推给用户点选（只推不自动订）
        if (Array.isArray(result.remainders) && result.remainders.length > 0) {
          await pushRemainderSlots(bot, chat, result.remainders)
            .catch(e => console.log('[延迟自动抢] 余段推送失败:', e.message))
        }
        failures.push({ slot, message: result.message || '未知错误' })
      }
      if (failures.length > 0 && bot && chat) {
        await bot.sendMessage(chat,
          `❌ *延迟自动预约失败*\n━━━━━━━━━━━━━━\n` +
          failures.map(f => formatSlotText(f.slot, getPlatformConfig(f.slot.place), { style: 'detail' }) + `\n🧨 ${escapeMarkdown(f.message)}`).join('\n\n'),
          { parse_mode: 'Markdown' }).catch(() => {})
      }
      if (guardSkips.length > 0 && bot && chat) {
        const lines = guardSkips.map(({ slot, blocks, reason }) => {
          const dayBlocks = blocks
            .map(b => `${fmtMinutes(b.start)}-${fmtMinutes(b.end)}${b.source === 'bear' ? '（Tennis Bear）' : `（${b.venue}）`}`)
            .join('、')
          const why = reason === 'extension-too-late'
            ? '原因：续场须在当天行程开始前、且距续场开场 2 小时以上决定，已过时限'
            : reason === 'too-late'
              ? '原因：距开场不足 1 小时，不再自动抢'
              : '原因：与当天已有安排不相连'
          return formatSlotText(slot, getPlatformConfig(slot.place), { style: 'detail' }) + `\n${why}` + (blocks.length > 0 ? `\n当天已有：${dayBlocks}` : '')
        })
        await bot.sendMessage(chat,
          `🚫 *延迟自动抢跳过（行程守卫）*\n━━━━━━━━━━━━━━\n` + lines.join('\n\n'),
          { parse_mode: 'Markdown' }).catch(() => {})
      }
    } finally {
      st.autoBooking = false
      delayedGrabRunning = false
    }
  }
}

// // 「选 Nh 场次」：用某场地的原始小时格按整块时长切分（mergeExactChunks，用户 2026-12-05 定）：
// 连续空位从段首切成 Nh 一块的场次、尾巴丢弃；之后 enrich → filter → 周末/祝日优先，
// 与定时扫描同一后段管线。仅在本次请求内生效，不写配置、不影响自动抓取。
function rematchPlaceSlots(platform, place, hours, rawCells) {
  const platformConfig = config.getPlatform(platform)
  const raw = (rawCells || []).filter(s => s.place === place)
  if (raw.length === 0) return []
  const merged = core.mergeExactChunks(raw, Number(hours) * 60)
  const filtered = core.filterSlotsByConfig(enrichSlots(merged, platform, platformConfig), platformConfig)
  registerEphemeralSlots(filtered)
  return sortWeekendOrHolidayFirst(filtered)
}

// 一键开关「这一批」推送的按钮（用户 2026-11-26 要求，并明确：只开关这一批、
// 不做全局开关；且只针对周末/祝日的自动推送，平日空位一律不处理——平日 19 点
// 空位虽然也参与持续推送，但不进批次、不带这个按钮）：单轮推送里周末/祝日
// 空位多于 PUSH_TOGGLE_THRESHOLD 个时，在本轮消息之后补发一条带「关闭这批
// 推送」按钮的消息。批次只记这批周末/祝日 slot 的 ucode（内存，最近 50 批）；
// 点按钮 → telegram-bot 回调 push_toggle_<批次id> → POST /api/push/toggle-batch
// → toggleBatchPush 翻转这批空位在持续推送登记里的 enabled（任一开着 → 全部
// 关；全关着 → 全部开，开时顺延一个间隔再推），按钮文字随之翻成「开启这批
// 推送」。新空位通知本身是一次性的，能开关的只有这批空位后续的持续推送
// 重推；其它批次、全局设置都不受影响。
const PUSH_TOGGLE_THRESHOLD = 5
const pushBatches = new Map()
let pushBatchSeq = 0
async function maybeSendPushToggle(bot, chatId, slots) {
  if (!Array.isArray(slots)) return
  const batchSlots = slots.filter(d => isWeekendOrHoliday(d))
  if (batchSlots.length <= PUSH_TOGGLE_THRESHOLD) return
  const batchId = `b${Date.now().toString(36)}${(pushBatchSeq += 1).toString(36)}`
  pushBatches.set(batchId, { ucodes: batchSlots.map(d => d.ucode), createdAt: Date.now() })
  while (pushBatches.size > 50) pushBatches.delete(pushBatches.keys().next().value)
  try {
    await bot.sendMessage(chatId, `📣 本轮周末/祝日空位推送了 ${batchSlots.length} 个。`, {
      reply_markup: { inline_keyboard: [[{ text: '🔕 关闭这批推送', callback_data: `push_toggle_${batchId}` }]] }
    })
  } catch (e) {
    console.log('[批次推送] 一键按钮消息发送失败:', e.message)
  }
}

// 翻转一批空位的持续推送开关。批次不存在 → null；批次空位都已注销 → success:false。
function toggleBatchPush(batchId) {
  const batch = pushBatches.get(batchId)
  if (!batch) return null
  const entries = []
  for (const ucode of batch.ucodes) {
    const entry = persistentPush.get(ucode)
    if (entry) entries.push(entry)
  }
  if (entries.length === 0) return { success: false, message: '这批空位已过期' }
  const target = !entries.some(e => e.enabled)
  for (const entry of entries) {
    entry.enabled = target
    if (target) entry.nextPushAt = Date.now() + getPersistentIntervalMs(entry.platform)
  }
  savePersistentPush()
  console.log(`[批次推送] 已${target ? '开启' : '关闭'} ${entries.length} 个空位的持续推送（批次 ${batchId}）`)
  return { success: true, enabled: target, count: entries.length }
}

// 分批发送 book 按钮（每批 MAX_INLINE_BUTTONS 个）。
// 持续推送覆盖的空位（周末/祝日 + 平日 19 点）另起一行附一个铃铛按钮（🔔 已开启 / 🔕 未开启），
// 点一下开关持续推送；覆盖外的平日空位不带铃铛、不参与持续推送。铃铛状态取自持续推送登记：
// 新增路径会先登记再推送，因此新增的覆盖内空位首推即显示 🔔；首推/全量推送里的覆盖内空位尚未登记，
// 显示 🔕，点一下即登记开启。
async function sendBookButtons(bot, chatId, slots, header) {
  for (let i = 0; i < slots.length; i += MAX_INLINE_BUTTONS) {
    const part = slots.slice(i, i + MAX_INLINE_BUTTONS)
    // 周末/祝日空位占两行：预约按钮独占一行（信息不再被同行铃铛挤截断），
    // 铃铛单独一行（文字仍是单个 emoji，已是最短；Telegram 里单独一行的按钮会拉满行宽）。
    const rows = []
    for (const d of part) {
      const bookBtn = {
        text: formatSlotText(d, getPlatformConfig(d.place)),
        callback_data: `book_${slotToken(d.ucode)}`
      }
      rows.push([bookBtn])
      if (!isPersistentPushEligible(d)) continue
      const enabled = persistentPush.get(d.ucode)?.enabled &&
        isPersistentPushEnabled(config.getEffective('PERSISTENT_PUSH_ENABLED', d.platform))
      rows.push([{ text: enabled ? '🔔' : '🔕', callback_data: `bell_${slotToken(d.ucode)}` }])
    }
    // header 为空时的文字行（用户 2026-12-06 定）：放本页第一条空位的信息（场地/日期/时间），
    // iOS 通知预览里直接能看到是哪天几点。背景：原想做完全无文字行，但 Telegram 不接受空文本——
    // 零宽空格 U+200B、盲文字形 U+2800 两种隐形字符均被判空 400（2026-12-05 23:37、12-06 00:16
    // 两次实测吃掉推送），只能退到「文字行 = 第一条空位信息」。
    const headText = header && String(header).trim() ? String(header) : null
    const h = headText
      ? (i === 0 ? headText : `${headText}\n（第 ${i / MAX_INLINE_BUTTONS + 1} 页）`)
      : formatSlotText(part[0], getPlatformConfig(part[0].place))
    await bot.sendMessage(chatId, h, { reply_markup: { inline_keyboard: rows } })
    // 只登记真正露面的按钮（用户 2026-12-11：折叠进「查看空位」的没见过，
    // 被订走却报已被预约）——登记收进发送函数，折叠快照不走这里
    markSlotsPushed(part)
  }
}

// slot 的显示组标签：
//   有 group → 该组；配置了 COURT_GROUPS 但未命中任何组 → "其他"；未配置 → ''（不分组）
function sectionGroupOf(d, platformConfig) {
  if (d.group) return d.group
  if (platformConfig?.COURT_GROUPS?.[d.place]) return '其他'
  return ''
}

// 统一 slot 归一化：补时间串、日期显示（祝日带「祝」）、ucode、uid。
// 定时扫描、手动扫描、按阈值重合并三处共用，保证同一 slot 在各路径下标识一致。
function enrichSlots(slots, platformName, platformConfig) {
  return slots.map(s => {
    const time = s.time || `${s.start}-${s.end}`
    const dateDisplay = formatDateDisplayFromIso(s.date) || s.dateDisplay || ''
    const ucode = core.buildUcode({ ...s, time, dateDisplay }, platformConfig)
    const uid = `${s.place}_${s.court}_${s.date}_${time}`
    return { ...s, platform: s.platform || platformName, time, dateDisplay, ucode, uid }
  })
}

// 周末/祝日在前，周末/祝日与平日各自按 日期+时间 先后
function sortWeekendOrHolidayFirst(list) {
  return list.slice().sort((a, b) => {
    // 头部组 = 周末/祝日 + 平日 19 点档（与持续推送资格 isPersistentPushEligible 同一口径；
    // 用户 2026-12-05 指出 19-21 的场没在列表顶部——此前排序只认周末/祝日，平日 19 点档漏了）
    const wa = isPersistentPushEligible(a) ? 0 : 1
    const wb = isPersistentPushEligible(b) ? 0 : 1
    if (wa !== wb) return wa - wb
    const ta = `${a.date || ''} ${a.start || a.time || ''}`
    const tb = `${b.date || ''} ${b.start || b.time || ''}`
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })
}

// ========================
// 月度放号提醒（RELEASE_REMINDER，未配置 = 不提醒）
// ========================
// 已提醒过的 JST 日期（platform → 'YYYY-MM-DD'），同一分钟内轮询不会重复触发
const releaseRemindedDay = new Map()

function getReleaseReminderConfig(name) {
  return config.getMergedConfig(name).RELEASE_REMINDER
}

function inReleaseWindow(name) {
  return isReleaseWindow(getReleaseReminderConfig(name))
}

// 放号日周末限定扫描窗口（11:30–12:30，utils.isReleaseWeekendScanWindow）：
// 期间常规扫描只查周末/祝日、基线只替换周末切片、持续推送只推周末/祝日。
// 无 RELEASE_REMINDER 的平台恒 false（非放号日/其它平台零影响）。
function isReleaseWeekendOnlyScanWindow(name, now = Date.now()) {
  return isReleaseWeekendScanWindow(getReleaseReminderConfig(name), now)
}

// 放号时刻：先发一条提醒（说明现在只能看、到点才能提交），再立刻重扫一次只推周末/祝日
async function triggerReleaseReminder(name, rr) {
  const b = getBotForPlatform(name)
  const chatId = getPlatformChatId(name)
  const openAt = rr?.OPEN_AT ? `${rr.OPEN_AT} 正式开放` : '即将开放'
  if (b && chatId) {
    // 指定抢单（PR #34）：尚未指定时在提醒里明说 12:00 不会自动抢
    const designatedCount = releaseTargetStore.list(getReleaseMonthPrefix()).filter(t => (t.platform || name) === name).length
    const designatedWarn = designatedCount === 0
      ? `\n⚠️ 尚未指定目标，12:00 不会自动抢。请在候选池消息里点 🎯 指定（或发 /pool 重新推送池子）。`
      : ''
    try {
      await b.sendMessage(
        chatId,
        `⏰ *放号提醒*\n━━━━━━━━━━━━━━\n${openAt}：新时段已放出，但按钮/输入框暂时还不能提交。\n` +
        `下面先推周末/祝日空位，到点再点预约。${designatedWarn}`,
        { parse_mode: 'Markdown' }
      )
      releaseMilestone(name, '提醒 已发')
    } catch (e) {
      console.log(`[放号提醒] ${name} 提醒发送失败:`, e.message)
    }
  }
  // 不再顺带触发全量扫描：2026-11-12 的 11:40 提醒排队了一次 8 分钟的全量
  // 扫描，正好把定向扫描堵到 12:07。提醒的目的（推周末/祝日空位）已由定向
  // 扫描的 🎯 候选池消息覆盖；且定向扫描未成功时全量扫描同样要等扫描器空闲，
  // 帮不上忙。提醒文本本身不变。
}

// 每 30s 轮询一次：到 REMIND_AT 那一分钟触发（每天最多一次）
function checkReleaseReminders() {
  const now = Date.now()
  const dayKey = jstDateKey(now)
  for (const name of activePlatformNames()) {
    const rr = getReleaseReminderConfig(name)
    if (!matchReleaseReminderMoment(rr, now)) continue
    if (releaseRemindedDay.get(name) === dayKey) continue
    releaseRemindedDay.set(name, dayKey)
    console.log(`[放号提醒] ${name} 触发（${dayKey} ${rr.REMIND_AT}）`)
    triggerReleaseReminder(name, rr).catch(e => console.log(`[放号提醒] ${name} 失败:`, e.message))
  }
}

// ========================
// 放号日定向扫描 + 自动抢（RELEASE_REMINDER，未配置 = 不启用）
// 时间线（JST）：每月 11 号放出下月时段（仅可见、不可提交）；放号日（DAY）11:00
// 定向扫描放号月锁定目标；12:00（OPEN_AT）自动开抢。
// 开抢名单（PR #34 起）：只抢用户事先指定的场次（指定抢单，见 release-targets.js），
// 指定为空 → 不开抢；定向扫描的自动挑选只作候选池展示参考与预热停靠首目标。
// 目标：放号月内周末/祝日优先、其次平日 19 点；每天最多两个时段（autoPickTargets：
// 连续 3–4 小时档优先（如 17–21、8–12），否则两个 2 小时段按 19:00 开始、最早上午、
// 最晚依次取）；单会话顺序抢（每批 1 个，一次申请只约一个）、失败记日志继续下一批；
// 每批成功后回 Home，下一批先试直接单日查询（被拒时重跑完整导航链）；放号时刻后
// 失败即换下一目标，不空转；结果推送汇总。
// 开关：平台顶层 RELEASE_AUTO_GRAB === false 时关闭（默认开启；/set edogawa:RELEASE_AUTO_GRAB false）。
// 扫描时刻：RELEASE_REMINDER 内的 RELEASE_SCAN_AT，缺省 11:00。
// 扫描节奏（2026-12-02 用户定）：11:00 定向扫描后保证一轮全量扫描完成（刷基线）；
// 11:30–12:30 常规扫描只查周末/祝日（基线只替换周末切片）；12:30 恢复全量。
// 开抢截止 = OPEN_AT+30 分（12:30，booking.js getGrabDeadlineMs），停靠会话销毁
// 上限与批量调用超时都对齐到截止之后。
// ========================
const releaseScannedDay = new Map() // platform -> dayKey（当日已成功定向扫描）
const releaseFullScanDay = new Map() // platform -> dayKey（当日「定向扫描后、11:30 前」全量扫描已确认完成）
const releaseGrabbedDay = new Map() // platform -> dayKey（当日已开抢）
const releaseTargets = new Map() // platform -> { dayKey, targets, at }（at = 锁定时刻，全量扫描刷基线判定用）
const releasePrepared = new Map() // platform -> { dayKey, count }（当日预热完成数；count>0 才提前开抢）
const releaseArchivedDay = new Map() // platform -> dayKey（当日开抢窗口结束归档已执行）
const releaseGrabOutcomes = new Map() // platform -> Map(ucode -> 开抢结果标签)（窗口结束归档时逐条标注用）

// 放号日里程碑日志（PR #30 打点，PR #31 瘦身）：统一标签 [放号] + 短句
// （节点名 + 关键键值），回溯时 grep 一个标签就能拉出放号日完整时间线
// （定向扫描/补全量/周末模式/提醒/预热/开抢/静默）。
// 只复用已有事件点打点，不新增请求、不改调用顺序（纯日志层）。
function releaseMilestone(name, text) {
  console.log(`[放号] ${text}`)
}
// 逐目标短标签：短场馆名+面 月-日 时段（如「谷河内Ｂ面 01-15 12:00-14:00」）
function milestoneSlotLabel(t) {
  return `${formatPlaceCourt(t.place, t.court)} ${String(t.date || '').slice(5)} ${t.time || ''}`
}
// 模式进出只在切换时打一行（不每轮刷屏）：周末限定扫描按平台跟踪，静默窗口全局一个
const weekendScanModeTrackers = new Map() // platform -> createTransitionTracker
const quietWindowTracker = createTransitionTracker()

function getReleaseMonthPrefix(now = Date.now()) {
  const key = jstDateKey(now) // YYYY-MM-DD
  const [y, m] = key.split('-').map(Number)
  const nm = m === 12 ? 1 : m + 1
  const ny = m === 12 ? y + 1 : y
  return `${ny}-${String(nm).padStart(2, '0')}`
}

function getReleaseScanAtMin(rr) {
  const parsed = parseHHMM(rr?.RELEASE_SCAN_AT || '11:00')
  return parsed ? parsed[0] * 60 + parsed[1] : 11 * 60
}

function getReleaseOpenAtMin(rr) {
  const parsed = parseHHMM(rr?.OPEN_AT || '')
  return parsed ? parsed[0] * 60 + parsed[1] : null
}

// 开抢时刻（分钟）：有预热会话时 OPEN_AT 前 1 分钟（11:59，30 秒轮询粒度下
// 约提前 30–60 秒；未开放拒绝由 booking 侧 E-203 原地重试兜住）；
// 无预热会话时 OPEN_AT 准点。OPEN_AT 未配置返回 null。
function getReleaseGrabMin(openMin, hasPrepared) {
  if (openMin == null) return null
  return hasPrepared ? openMin - 1 : openMin
}

// 放号日（任一平台 RELEASE_REMINDER 的 DAY；仅 edogawa 配置了它）
function getReleaseDay() {
  for (const name of activePlatformNames()) {
    const norm = normalizeReleaseReminder(getReleaseReminderConfig(name))
    if (norm) return norm.day
  }
  return null
}

// 放号日静默窗口（全局，JST）：11:45–12:10，期间不启动新的常规扫描、不执行
// 持续推送。豁免：11:00 定向扫描、11:40 提醒、11:45 预热触发、开抢本身。
// now 是毫秒时间戳（默认 Date.now()）；jstParts 只认数字，Date 对象会被
// 字符串拼接丢掉 +9h，所以这里先归一化。
function isReleaseQuietWindow(now = Date.now()) {
  const t = now instanceof Date ? now.getTime() : now
  const day = getReleaseDay()
  if (day == null) return false
  const p = jstParts(t)
  if (p.d !== day) return false
  const curMin = p.h * 60 + p.mi
  return curMin >= 11 * 60 + 45 && curMin < 12 * 60 + 10
}

// 放号日定向扫描优先窗口：从定向扫描时刻（RELEASE_SCAN_AT，缺省 11:00）到开放
// 时刻之间、且当日定向扫描尚未成功时为真——期间不启动新的常规扫描。
// 2026-11-12 的教训：Edogawa 全量扫描一轮约 8 分钟且跑完立即重启，定向扫描
// 每次 30s 轮询都撞上 busy 被静默跳过，直到 12:07 才锁定（开抢之后）。
// 定向扫描一成功（releaseScannedDay 记上当日）本窗口立即失效，常规扫描恢复。
function isReleaseScanPriorityWindow(name, now = Date.now()) {
  const rr = getReleaseReminderConfig(name)
  const norm = normalizeReleaseReminder(rr)
  if (!norm) return false
  const p = jstParts(now)
  if (p.d !== norm.day) return false
  if (releaseScannedDay.get(name) === jstDateKey(now)) return false
  const curMin = p.h * 60 + p.mi
  const openMin = getReleaseOpenAtMin(rr)
  return curMin >= getReleaseScanAtMin(rr) && (openMin == null || curMin < openMin)
}

// 放号目标排序：周末/祝日优先、其次平日 19 点；同档按日期+时间先后
function sortReleaseTargets(list) {
  const tier = d => (isWeekendOrHoliday(d) ? 0 : (getSlotStartHour(d) === 19 ? 1 : 2))
  return list.slice().sort((a, b) => {
    const ta = tier(a); const tb = tier(b)
    if (ta !== tb) return ta - tb
    const ka = `${a.date || ''} ${a.start || a.time || ''}`
    const kb = `${b.date || ''} ${b.start || b.time || ''}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

// 从已 enriched+filtered 的空位里选放号目标：放号月 +（周末/祝日 或 平日 19 点），
// 每天最多两个（autoPickTargets { maxPerDay: 2 }：一个连续 3–4 小时档，或两个 2 小时段，
// 并跳过已自动预约过的 uid/日期）。
// 注意：某天选中的目标未必本身就是 19 点档（例：上午 8–12 连续档），
// 但它属于 19:00 日——必须按“天”过滤，不能按“时段”过滤，否则会被筛掉。
// 先从全部候选里算出合格的天（周末/祝日，或当天有覆盖 19:00 的时段，
// 如 19–21 或 17–21），再保留这些天里的已选目标。
function selectReleaseTargets(slots, releaseMonth) {
  const cands = slots.filter(d => String(d.date || '').startsWith(releaseMonth))
  const picked = core.autoPickTargets(cands, autoBookedUIDs, autoBookedDayKeys, { maxPerDay: 2 })
  const goodDays = new Set()
  for (const d of cands) {
    if (isWeekendOrHoliday(d) || core.slotCoversHour(d, 19 * 60)) {
      const dk = parseSlotDayKey(d)
      if (dk) goodDays.add(dk)
    }
  }
  const kept = picked.filter(d => goodDays.has(parseSlotDayKey(d)))
  return sortReleaseTargets(kept)
}

// ========================
// 放号指定抢单（PR #34，用户 2026-12-03 拍板）：开抢只抢事先指定的场次，
// 指定为空 → 不开抢。自动挑选（selectReleaseTargets）退为候选池展示参考（⭐）。
// 指定入口：Telegram 池子消息的 🎯 按钮（回调经 telegram-bot 转发
// POST /api/release/targets/toggle）+ monitor HTTP 接口（主会话替用户录入）。
// 移除一律入档（release-targets-archive.json），窗口结束自动归档带开抢结果。
// ========================

// 候选池构建 + 落盘（定向扫描与手动生成共用）：返回 { pool, picked }
function buildAndStoreReleasePool(name, filtered, releaseMonth, enriched = null) {
  const pool = buildCandidatePool(filtered, releaseMonth)
  const picked = selectReleaseTargets(filtered, releaseMonth)
  const monthSeen = enriched
    ? enriched.some(d => String(d.date || '').startsWith(releaseMonth))
    : null
  releaseTargetStore.setPool(releaseMonth, pool, picked.map(d => d.ucode), monthSeen)
  return { pool, picked }
}

// 定时扫描搭车刷新候选池（PR #40）：每轮全量扫描成功后用本轮结果刷新已存池子，
// 按钮只读存池即时展示，不再现扫（现扫与定时扫描近乎无缝衔接，必然频繁相撞）。
// 口径与定向扫描完全一致（buildCandidatePool 的 goodDays + selectReleaseTargets 的 ⭐）；
// 按片替换（周末限定轮只替周末片）；指定名单独立存储，刷新不冲指定。
// 只许在扫描成功且通过暴跌防护的路径调用——失败/跳过轮次不刷新（PR #11 红线）。
function refreshReleasePoolFromScan(name, filtered, enriched, weekendScan) {
  const releaseMonth = getReleaseMonthPrefix()
  const pool = buildCandidatePool(filtered, releaseMonth)
  const picked = selectReleaseTargets(filtered, releaseMonth)
  const monthSeen = (enriched || []).some(d => String(d.date || '').startsWith(releaseMonth))
  const rec = releaseTargetStore.refreshPool(releaseMonth, pool, {
    weekendOnly: !!weekendScan,
    pickedUcodes: picked.map(d => d.ucode),
    monthSeen
  })
  console.log(`[放号指定] ${name} 候选池随扫描刷新（${releaseMonth}）：${(rec.slots || []).length} 个候选（${weekendScan ? '仅周末片，工作日片冻结' : '双片全量'}）`)
  return rec
}

// 指定名单窗口前同步清理（PR #52，用户 2026-12-04 拍板）：指定条目被别人先
// 订走时，随每轮成功扫描同步出名单，让名单全程真实、用户能及时补指定。
// 与池子刷新挂同一切点、同一信任门槛（扫描成功且过暴跌防护才走到这里）。
// 判定以本轮完整可订集合（filtered）为准，绝不用池子成员资格（池子有
// goodDays 过滤与分片冻结，会误伤仍可订的条目）；同一条目连续两轮「覆盖且
// 缺席」才移除（judgeDesignatedSync + designatedAbsenceTracker），周末限定轮
// 不判定工作日条目。移除入档：原因=同步清理出名单、结果=已被预订（窗口前）
// （不计入 grabProgress 的 taken）。按用户定版不发任何 Telegram 通知，
// 只记日志；移除后即使时段再空出来也只回池子、不自动恢复指定。
// 开抢前复核剔除（PR #50）仍是最后兜底，本函数不替代它。
function syncRemoveTakenDesignated(name, filtered, weekendScan, holes = null) {
  const releaseMonth = getReleaseMonthPrefix()
  const designated = releaseTargetStore.list(releaseMonth)
    .filter(t => (t.platform || name) === name)
  const availableUcodes = new Set((filtered || []).map(d => d.ucode))
  const verdicts = judgeDesignatedSync(designated, availableUcodes, { weekendOnly: !!weekendScan, holes })
  const due = designatedAbsenceTracker.observe(designated, verdicts)
  const removed = []
  for (const ucode of due) {
    const archived = releaseTargetStore.remove(
      releaseMonth, ucode, REASON_SYNC_REMOVE, RESULT_TAKEN_PRE_WINDOW
    )
    if (archived) removed.push(archived)
  }
  if (removed.length) {
    console.log(`[放号指定] ${name} 同步移除已被预订的指定 ${removed.length} 条（连续两轮确认）：${removed.map(t => `${t.dateDisplay || t.date} ${t.time || ''} ${formatPlaceCourt(t.place, t.court)}`).join('、')}`)
  }
  return removed
}

// 池子截至时间文案（PR #40 分片版）：两片刷新时间一致 → 单个「截至 HH:MM」；
// 不一致（如放号日周末片已刷到 12:05、工作日晚场片冻结在 11:00）→ 如实分开标注，
// 不用一个总时间糊过去。返回括号内文案（不含括号本身），无时间 → ''。
function fmtPoolAsOf(poolRec) {
  const f = ts => {
    const p = jstParts(ts)
    return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`
  }
  const we = poolRec?.slices?.weekend?.refreshedAt
  const wd = poolRec?.slices?.weekday?.refreshedAt
  if (we && wd && we !== wd) return `周末/祝日截至 ${f(we)}、工作日晚场截至 ${f(wd)} 的扫描`
  const t = we || wd || poolRec?.generatedAt
  return t ? `截至 ${f(t)} 的扫描` : ''
}

// 池子按钮标签：「谷河内 · Ｂ面 · 19-21」，已指定加 ✓ 前缀，无图标
function poolButtonLabel(d, designated) {
  const venue = placeShort(d.place)
  let court = String(d.court || '').replace('テニス', '')
  if (court.startsWith(venue)) court = court.slice(venue.length)
  // スポーツランド短名是「江户川」，官网面名带ランド前缀（ランドＢ面）→ 只留面
  if (court.startsWith('ランド')) court = court.slice('ランド'.length)
  const m = String(d.time || '').match(/^(\d+):(\d+)-(\d+):(\d+)$/)
  const hours = m ? ((+m[3] * 60 + +m[4]) - (+m[1] * 60 + +m[2])) / 60 : null
  const dur = hours && hours > 0 ? `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h` : ''
  const parts = [venue, court, shortTimeRange(d.time), dur].filter(Boolean)
  return `${designated ? '✓ ' : ''}${parts.join(' · ')}`
}

// 按钮短时段：「08:00-10:00」→「8-10」，带分钟保留「17:30-19:30」
function shortTimeRange(time) {
  const m = String(time || '').match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/)
  if (!m) return String(time || '')
  const f = (h, mi) => mi === '00' ? String(Number(h)) : `${Number(h)}:${mi}`
  return `${f(m[1], m[2])}-${f(m[3], m[4])}`
}

// 候选池 Telegram 推送：头消息（规则+计数）→ 按日分组的 🎯 切换按钮 → 汇总（已指定 N 个 + 清空按钮）
async function pushReleasePoolMessages(name, releaseMonth, pool, picked) {
  const b = getBotForPlatform(name)
  const chatId = getPlatformChatId(name)
  if (!b || !chatId) return
  const pickedUcodes = new Set((picked || []).map(d => d.ucode))
  const designated = releaseTargetStore.list(releaseMonth)
  const designatedUcodes = new Set(designated.map(d => d.ucode))
  // 展示瘦身（2026-12-11 用户反馈刷屏）：池子口径不变（复核/指定仍按全池），
  // 展示只留周末/祝日全天 + 平日 19:00 起（17/18 点开的也不要，用户 2026-12-11）——平日白天档占池子近七成，
  // 全推出来按钮截断、信息看不全。已指定的平日白天条目仍在汇总里如实标注。
  const displayPool = pool.filter(d => isWeekendOrHoliday(d) || String(d.start || d.time || '') >= '19:00')
  const weCount = displayPool.filter(d => isWeekendOrHoliday(d)).length
  const asOf = fmtPoolAsOf(releaseTargetStore.getPool(releaseMonth))
  try {
    await b.sendMessage(
      chatId,
      `🎯 *放号指定抢单（${releaseMonth}）*\n━━━━━━━━━━━━━━\n候选池${asOf ? `（${asOf}）` : ''}共 ${pool.length} 个空位，下面只展示周末/祝日 + 平日 19 点起共 ${displayPool.length} 个（周末/祝日 ${weCount} 个）。\n点下面各日的按钮标记要抢的场次：*12:00 只抢已指定的，一个都不指定就不抢*。\n当前已指定 ${designated.length} 个。`,
      { parse_mode: 'Markdown' }
    )
  } catch (e) { console.log(`[放号指定] ${name} 池子头消息发送失败:`, e.message) }
  // 按日分组：一天一条消息，按钮 2 个一行；已指定带 ✓，自动挑选参考带 ⭐
  const byDay = new Map()
  for (const d of displayPool) {
    const dk = parseSlotDayKey(d) || d.date
    if (!byDay.has(dk)) byDay.set(dk, [])
    byDay.get(dk).push(d)
  }
  for (const dk of [...byDay.keys()].sort()) {
    const daySlots = byDay.get(dk).slice().sort((a, c) => {
      const ka = `${a.start || a.time || ''} ${a.place || ''} ${a.court || ''}`
      const kc = `${c.start || c.time || ''} ${c.place || ''} ${c.court || ''}`
      return ka < kc ? -1 : ka > kc ? 1 : 0
    })
    const rows = []
    for (let i = 0; i < daySlots.length; i += 2) {
      rows.push(daySlots.slice(i, i + 2).map(d => ({
        text: poolButtonLabel(d, designatedUcodes.has(d.ucode)),
        callback_data: `rtg_${slotToken(d.ucode)}`
      })))
    }
    try {
      await b.sendMessage(chatId, `📅 ${daySlots[0].dateDisplay || dk}（${daySlots.length} 个）`, {
        reply_markup: { inline_keyboard: rows }
      })
    } catch (e) { console.log(`[放号指定] ${name} 池子日消息发送失败（${dk}）:`, e.message) }
  }
  // 已指定但已退出最新池子的条目：指定保留（开抢前复核会剔除并入档），展示时如实标注
  const poolUcodes = new Set(pool.map(d => d.ucode))
  const missing = designated.filter(t => !poolUcodes.has(t.ucode))
  const missingText = missing.length
    ? `\n⚠️ 其中 ${missing.length} 个已不在最新池子（开抢前复核会剔除）：\n${missing.map(t => `· ${t.dateDisplay || t.date} ${t.time || ''} ${formatPlaceCourt(t.place, t.court)}`).join('\n')}`
    : ''
  try {
    await b.sendMessage(
      chatId,
      `🎯 已指定 ${designated.length} 个 — 12:00 只抢这些（开抢窗口结束后名单自动归档）${missingText}`,
      { reply_markup: { inline_keyboard: [[{ text: '🗑️ 清空指定', callback_data: 'rtg_clear' }]] } }
    )
  } catch (e) { console.log(`[放号指定] ${name} 池子汇总消息发送失败:`, e.message) }
}

// 即时查看已存候选池（PR #40，POST /api/release/pool/view、Telegram「🎯 次月抢场」用）：
// 不触发任何扫描——池子由定时扫描/定向扫描自动刷新，这里只把存池按日推送。
// 空池按原因如实回一条：官网还没放出下月格子（monthSeen=false）/ 暂无符合条件的场次。
async function pushStoredReleasePool(name) {
  const releaseMonth = getReleaseMonthPrefix()
  const poolRec = releaseTargetStore.getPool(releaseMonth)
  const slots = poolRec && Array.isArray(poolRec.slots) ? poolRec.slots : []
  if (slots.length === 0) {
    const monthSeen = !!(poolRec && poolRec.monthSeen)
    const b = getBotForPlatform(name)
    const chatId = getPlatformChatId(name)
    const text = monthSeen
      ? `🎯 *放号候选池（${releaseMonth}）*\n━━━━━━━━━━━━━━\n暂无符合条件的场次（周末/祝日或平日 19 点档）。\n扫描还在继续，有符合条件的空位会自动进池，到时点「🎯 次月抢场」即可点选。`
      : `🎯 *放号候选池（${releaseMonth}）*\n━━━━━━━━━━━━━━\n${releaseMonth} 的格子官网还没放出来，暂时没有候选池。\n放出来后定时扫描会自动生成，到时点「🎯 次月抢场」即可点选。`
    if (b && chatId) {
      try { await b.sendMessage(chatId, text, { parse_mode: 'Markdown' }) }
      catch (e) { console.log(`[放号指定] ${name} 空池说明发送失败:`, e.message) }
    }
    return {
      success: true, empty: true, month: releaseMonth, count: 0,
      reason: monthSeen ? 'no-candidates' : 'not-released',
      generatedAt: poolRec ? poolRec.generatedAt : null,
      weekendAsOf: poolRec?.slices?.weekend?.refreshedAt || null,
      weekdayAsOf: poolRec?.slices?.weekday?.refreshedAt || null
    }
  }
  const picked = (poolRec.pickedUcodes || []).map(ucode => ({ ucode }))
  await pushReleasePoolMessages(name, releaseMonth, slots, picked)
  return {
    success: true, empty: false, month: releaseMonth, count: slots.length,
    generatedAt: poolRec.generatedAt,
    weekendAsOf: poolRec.slices?.weekend?.refreshedAt || null,
    weekdayAsOf: poolRec.slices?.weekday?.refreshedAt || null
  }
}

// 手动生成候选池（POST /api/release/pool，诊断用；PR #40 起 Telegram /pool 改走
// /api/release/pool/view 即时查看存池，池子由定时扫描自动刷新）：独立扫一遍放号月，
// 不碰 lastSet/currentSlotMap、不设 releaseScannedDay，与放号日定向扫描互不干扰，
// 因此放号日前一两天就能先生成池子从容指定。push=false 时只落盘不发消息（接口实测用）。
async function generateReleasePool(name, { push = true } = {}) {
  const st = runtime[name]
  const platformConfig = config.getPlatform(name)
  if (!st || platformConfig.enabled === false) return { success: false, message: '平台不存在或未启用' }
  if (st.scanning || st.releaseScanning) return { success: false, message: '扫描进行中，请稍后再试' }
  const adapter = loadPlatform(name)
  if (!adapter) return { success: false, message: '平台适配器不可用' }
  const releaseMonth = getReleaseMonthPrefix()
  st.releaseScanning = true
  try {
    const slots = await adapter.fetchSlots(platformConfig, { releaseMonth })
    const enriched = enrichSlots(slots, name, platformConfig)
    const filtered = core.filterSlotsByConfig(enriched, platformConfig)
    const { pool, picked } = buildAndStoreReleasePool(name, filtered, releaseMonth, enriched)
    console.log(`[放号指定] ${name} 候选池已生成（${releaseMonth}）：${pool.length} 个候选，自动挑选参考 ${picked.length} 个`)
    if (push) await pushReleasePoolMessages(name, releaseMonth, pool, picked)
    return { success: true, month: releaseMonth, poolCount: pool.length, pickedCount: picked.length }
  } catch (e) {
    console.log(`[放号指定] ${name} 候选池生成失败:`, e.message)
    return { success: false, message: e.message }
  } finally {
    st.releaseScanning = false
  }
}

async function runReleaseTargetScan(name) {
  const st = runtime[name]
  const platformConfig = config.getPlatform(name)
  if (!st || platformConfig.enabled === false || st.paused) return false
  if (st.scanning || st.releaseScanning) {
    // 不再静默返回：2026-11-12 定向扫描被常规扫描堵了近一小时无人知晓，
    // 每次跳过都记一笔，30s 轮询会再来（checkReleaseFlow）
    console.log(`[放号抢] ${name} 定向扫描跳过：扫描进行中（scanning=${!!st.scanning} releaseScanning=${!!st.releaseScanning}），等待下轮重试`)
    return false
  }
  const adapter = loadPlatform(name)
  if (!adapter) return false
  const releaseMonth = getReleaseMonthPrefix()
  st.releaseScanning = true
  const scanStartedAt = Date.now()
  releaseMilestone(name, `定向扫描 开始 月=${releaseMonth}`)
  try {
    const slots = await adapter.fetchSlots(platformConfig, { releaseMonth })
    const enriched = enrichSlots(slots, name, platformConfig)
    const filtered = core.filterSlotsByConfig(enriched, platformConfig)
    let targets = selectReleaseTargets(filtered, releaseMonth)
    targets = await applyReleaseBookedOverlapFilter(name, targets)
    // 注意：不碰 lastSet/currentSlotMap，不干扰定时扫描的 diff/推送状态
    releaseTargets.set(name, { dayKey: jstDateKey(Date.now()), targets, at: Date.now() })
    releaseScannedDay.set(name, jstDateKey(Date.now()))
    // 指定抢单（PR #34）：定向扫描后同步刷新候选池并推送指定入口；
    // 上面的自动挑选结果只作池子里的 ⭐ 参考与预热停靠首目标，不再直接开抢。
    const { pool } = buildAndStoreReleasePool(name, filtered, releaseMonth, enriched)
    await pushReleasePoolMessages(name, releaseMonth, pool, targets)
    console.log(`[放号抢] ${name} 定向扫描锁定 ${targets.length} 个目标（${releaseMonth}，候选池 ${pool.length} 个）`)
    releaseMilestone(name, `定向扫描 成功 锁定${targets.length} ${formatDurationShort(Date.now() - scanStartedAt)}`)
    return true
  } catch (e) {
    console.log(`[放号抢] ${name} 定向扫描失败:`, e.message)
    releaseMilestone(name, `定向扫描 失败 ${e.message} ${formatDurationShort(Date.now() - scanStartedAt)}`)
    return false
  } finally {
    st.releaseScanning = false
  }
}

async function runWithConcurrency(items, limit, fn) {
  const results = new Array(items.length)
  let idx = 0
  const workers = Array.from({ length: Math.max(1, limit) }, async () => {
    while (idx < items.length) {
      const i = idx++
      try { results[i] = await fn(items[i]) } catch (e) { results[i] = { success: false, message: e.message } }
    }
  })
  await Promise.all(workers)
  return results
}

// 常规并行抢场（无预热会话时；与今天完全一致）：3 并行、失败重试一轮。
// 返回与 targets 一一对应的结果数组。
// opts.retry=false（PR #54 尾部轮用）：跳过内部 5 秒重试，尾部轮严格每目标一次。
async function runParallelReleaseGrab(targets, name, { retry = true } = {}) {
  const attempt = async (t) => {
    const attemptStartedAt = Date.now()
    const r = await callBookingService(t, name)
    releaseMilestone(name, `抢 ${r.success ? '✓' : '✗'} ${milestoneSlotLabel(t)}${r.success ? '' : ` ${r.message || '未知'}`} ${formatDurationShort(Date.now() - attemptStartedAt)}`)
    if (r.success) {
      autoBookedUIDs.add(t.uid)
      const dk = parseSlotDayKey(t)
      if (dk) autoBookedDayKeys.add(dk)
      saveAutoBooked()
      cleanupAfterBooked(t)
    }
    return r
  }
  const results = await runWithConcurrency(targets, 3, attempt)
  const retryable = /timeout|timed out|ECONN|EAI_AGAIN|socket hang up|Busy|50[0-9]/i
  const failed = retry
    ? targets.map((t, i) => ({ t, r: results[i] })).filter(({ r }) => !r.success && !r.noRetry && !r.dryRun && retryable.test(String(r.message || '')))
    : []
  if (failed.length > 0) {
    console.log(`[放号抢] ${name} ${failed.length} 个失败可重试，5s 后重试一轮`)
    await new Promise(r => setTimeout(r, 5000))
    const retryResults = await runWithConcurrency(failed.map(f => f.t), 3, attempt)
    retryResults.forEach((r, i) => { results[targets.indexOf(failed[i].t)] = r })
  }
  return results
}


// 尝试一波目标（替补分波共用）：有预热会话走单会话批量链（顺序抢，
// 纯 API 无浏览器回退），否则常规并行。返回 { results, viaBatch,
// wholesaleFailed }，results 与 subset 一一对应。
// 批量整体失败（网络/超时）标 wholesaleFailed：调用方不再继续下一波/尾部，
// 沿用「不重跑防重复下单」stance。预热会话不存在时回退并行（与旧行为一致）。
async function attemptGrabTargets(subset, name, { hasPrepared = false, retry = true } = {}) {
  if (!hasPrepared) {
    return { results: await runParallelReleaseGrab(subset, name, { retry }), viaBatch: false, wholesaleFailed: false }
  }
  const batchRes = await callBookingServiceBatch(subset, name).catch(e => ({ success: false, message: e.message }))
  if (batchRes && batchRes.noParkedSession) {
    console.log(`[放号抢] ${name} 预热会话不存在，回退到常规并行抢场`)
    return { results: await runParallelReleaseGrab(subset, name, { retry }), viaBatch: false, wholesaleFailed: false }
  }
  if (batchRes && Array.isArray(batchRes.results)) {
    const byUid = new Map()
    for (const r of batchRes.results) {
      const slot = r.slot || {}
      if (slot.uid) byUid.set(slot.uid, r)
      if (slot.ucode) byUid.set(slot.ucode, r)
    }
    const results = subset.map(t => byUid.get(t.uid) || byUid.get(t.ucode) || { success: false, message: '批量结果中未找到该目标' })
    for (let i = 0; i < subset.length; i++) {
      if (results[i].success) {
        autoBookedUIDs.add(subset[i].uid)
        const dk = parseSlotDayKey(subset[i])
        if (dk) autoBookedDayKeys.add(dk)
        cleanupAfterBooked(subset[i])
      }
    }
    saveAutoBooked()
    return { results, viaBatch: true, wholesaleFailed: false }
  }
  console.log(`[放号抢] ${name} 批量调用失败：${batchRes?.message || '未知'}（不再并行重跑）`)
  return {
    results: subset.map(() => ({ success: false, message: batchRes?.message || '批量调用失败' })),
    viaBatch: false,
    wholesaleFailed: true
  }
}

// 开抢失败分类（PR #50，仅决定名单去留，不影响抢单本身）：
// 「已被抢走」= 明确业务终态——官网业务拒绝（kind:'business'，或批量链的
// 「官网业务拒绝」文案）、已被预约/满员类（与 edogawa booking.js 内既有
// 业务失败正则同口径）。命中技术类文案（超时/断连/5xx/Busy，与并行抢的
// 可重试正则同口径）一律不算被抢走。其余失败按技术失败处理：留在名单，
// 窗口内既有重试节奏不变，窗口结束归档时标 失败。
const GRAB_TAKEN_RE = /业务拒绝|已被预约|可能已被预约|未找到匹配的空闲时段|空きがありません|空きがない|満席|満員|予約可能な数量を超え/
const GRAB_TECHNICAL_RE = /timeout|timed out|超时|ECONN|EAI_AGAIN|socket hang up|Busy|E-203|申込期間外|50[0-9]/i
function isGrabTakenFailure(r) {
  if (!r || r.success) return false
  if (r.kind === 'technical') return false
  if (r.kind === 'business') return true
  const msg = String(r.message || '')
  if (GRAB_TECHNICAL_RE.test(msg)) return false
  return GRAB_TAKEN_RE.test(msg)
}

// 会话级失败（PR #54）：预热单会话失效/被踢回登录页这类失败不是单个目标的
// 问题——尾部重试若逐个目标重跑只会把后面的目标一个个烧掉。这类失败不进
// 尾部逻辑：目标按技术失败留名单，靠既有会话重建路径（下一波重新预热）恢复。
const GRAB_SESSION_RE = /会话失效|被跳转到登录页|sessionDead/
function isGrabSessionFailure(r) {
  if (!r || r.success) return false
  return GRAB_SESSION_RE.test(String(r.message || ''))
}

// 开抢截止（OPEN_AT+30 分）前才允许启动尾部轮；到点即停（booking 侧每批
// 也有自己的 deadline 兜底，这里是 monitor 侧的不启动/不再启动判断）。
function releaseGrabBeforeDeadline(name) {
  const openMin = getReleaseOpenAtMin(getReleaseReminderConfig(name))
  if (openMin == null) return true
  const p = jstParts(Date.now())
  return (p.h * 60 + p.mi) < openMin + 30
}

async function runReleaseGrab(name) {
  const st = runtime[name]
  const platformConfig = config.getPlatform(name)
  if (!st || platformConfig.enabled === false || st.paused) return
  if (platformConfig.RELEASE_AUTO_GRAB === false) return
  if (st.releaseGrabbing) return
  const dayKey = jstDateKey(Date.now())
  if (releaseGrabbedDay.get(name) === dayKey) return
  st.releaseGrabbing = true
  let grabStartedAt = Date.now()
  try {
    const releaseMonth = getReleaseMonthPrefix()
    const b = getBotForPlatform(name)
    const chatId = getPlatformChatId(name)
    // 指定抢单（PR #34）：开抢名单只来自指定名单（按日期/时间/场馆排序），
    // 自动挑选不再兜底——指定为空 → 不开抢，只发一条说明。
    // outcomes 保留作内部记账：终局条目（订成/被抢走/复核剔除）由 PR #50
    // 即时出名单并写存档结果，窗口结束归档只给名单里剩下的条目（技术失败/
    // 未执行）取这里的标注，存档结果以出名单时写入的为准。
    const outcomes = new Map()
    releaseGrabOutcomes.set(name, outcomes)
    const designated = sortDesignatedTargets(
      releaseTargetStore.list(releaseMonth).filter(t => (t.platform || name) === name)
    )
    if (designated.length === 0) {
      releaseGrabbedDay.set(name, dayKey)
      releaseMilestone(name, '开抢 跳过 无指定目标')
      if (b && chatId) {
        try { await b.sendMessage(chatId, `🎯 *放号开抢*\n━━━━━━━━━━━━━━\n未指定任何目标，本次不自动抢。`, { parse_mode: 'Markdown' }) } catch (e) { console.log(`[放号抢] ${name} 消息发送失败:`, e.message) }
      }
      return
    }
    // 与已有预订跨馆重叠：只逐条打日志提示、不剔除（手动指定优先，官网数量上限自然把关）
    try {
      const dayKeys = [...new Set(designated.map(t => parseSlotDayKey(t)).filter(Boolean))]
      const blocks = await fetchBookedBlocksForDays(dayKeys)
      const { dropped: overlapHits } = filterCrossVenueOverlaps(designated, blocks)
      for (const { target, hit } of overlapHits) {
        console.log(`[放号抢] ${name} 指定目标与已有预订跨馆重叠（按指定开抢，官网可能拒）：${target.dateDisplay || target.date} ${target.time} ${target.place}（已有 ${hit.venue} ${fmtMinutes(hit.start)}-${fmtMinutes(hit.end)}）`)
      }
    } catch (e) {
      console.log(`[放号抢] ${name} 已有预订拉取失败，跳过指定目标重叠提示: ${e.message}`)
    }
    // 用当天 11:00 定向扫描的最新候选池复核：不在池子里的指定条目剔除（逐条记日志，归档标 被 11:00 复核剔除）
    let targets = designated
    let reviewDropped = []
    const poolRec = releaseTargetStore.getPool(releaseMonth)
    if (poolRec && Array.isArray(poolRec.slots) && poolRec.slots.length > 0) {
      const resolved = resolveDesignatedGrabList(designated, poolRec.slots)
      targets = resolved.kept
      reviewDropped = resolved.dropped
      for (const t of reviewDropped) {
        outcomes.set(t.ucode, RESULT_REVIEW_DROPPED)
        // PR #50：复核剔除是终局，立即出名单（存档标注 被 11:00 复核剔除），
        // 不等窗口结束；窗口结束归档只处理名单里剩下的条目，不会重复归档。
        releaseTargetStore.remove(releaseMonth, t.ucode, REASON_GRAB_OUTCOME, RESULT_REVIEW_DROPPED)
        console.log(`[放号抢] ${name} 指定目标已不在最新候选池，剔除：${milestoneSlotLabel(t)}`)
      }
      if (reviewDropped.length > 0) {
        console.log(`[放号抢] ${name} 候选池复核：剔除 ${reviewDropped.length} 个，保留 ${targets.length} 个`)
      }
    } else {
      console.log(`[放号抢] ${name} 无当日候选池可复核，按指定名单直接开抢（${targets.length} 个）`)
    }
    // 跳过已自动预约成功的（重入/重启后防重复下单）；已到手 = 终局，
    // PR #50 起立即出名单（存档标注 已订成），不再等窗口结束归档标注
    targets = targets.filter(d => {
      if (autoBookedUIDs.has(d.uid)) {
        outcomes.set(d.ucode, RESULT_BOOKED)
        releaseTargetStore.remove(releaseMonth, d.ucode, REASON_GRAB_OUTCOME, RESULT_BOOKED)
        return false
      }
      return true
    })
    if (targets.length === 0) {
      releaseGrabbedDay.set(name, dayKey)
      // PR #54：归零路径也补「开始」行，与「结束」成对（此前只有结束行，回溯对不齐）
      releaseMilestone(name, '开抢 开始 目标0')
      releaseMilestone(name, '开抢 结束 目标0')
      if (b && chatId) {
        try { await b.sendMessage(chatId, `🎯 *放号开抢*\n━━━━━━━━━━━━━━\n指定目标均已被剔除或已预约，本次无可抢目标。`, { parse_mode: 'Markdown' }) } catch (e) { console.log(`[放号抢] ${name} 消息发送失败:`, e.message) }
      }
      return
    }
    // 成功上限（替补逻辑，2026-12-11）：RELEASE_REMINDER.TARGET_SUCCESS_COUNT
    // 优先，其次 data 文件 successCap（POST /api/release/targets/cap 设置）；
    // 都没有 = 不限制（旧行为一波全抢）。有上限时按「还差几个」分波：
    // 主目标（priority 0）在前、替补（priority 1）在后，抢满即停，
    // 未轮到的替补标 抢满未尝试（不算失败）。
    const rrCap = Number(getReleaseReminderConfig(name)?.TARGET_SUCCESS_COUNT)
    const successCap = Number.isInteger(rrCap) && rrCap > 0
      ? rrCap
      : releaseTargetStore.getSuccessCap(releaseMonth)
    console.log(`[放号抢] ${name} 开抢 ${targets.length} 个目标${successCap ? `（成功上限 ${successCap}，含替补）` : ''}`)
    const prep = releasePrepared.get(name)
    const hasPrepared = prep && prep.dayKey === dayKey && prep.count > 0
    if (hasPrepared) console.log(`[放号抢] ${name} 使用预热单会话顺序抢`)
    grabStartedAt = Date.now()
    releaseMilestone(name, `开抢 开始 目标${targets.length}${successCap ? ` 上限${successCap}` : ''}`)
    const results = new Array(targets.length).fill(null)
    let mainViaBatch = false
    let batchWholesaleFailed = false
    const runWave = async (indices, retry) => {
      const subset = indices.map(i => targets[i])
      const out = await attemptGrabTargets(subset, name, { hasPrepared, retry })
      indices.forEach((ti, k) => { results[ti] = out.results[k] })
      if (out.viaBatch) mainViaBatch = true
      if (out.wholesaleFailed) batchWholesaleFailed = true
      return out
    }
    // 主轮分波：无上限一波全取；有上限每波只取还差的个数（绝不超抢）。
    // 批量整体失败即停（结果不确定，不再烧替补，沿用防重复下单 stance）。
    while (true) {
      const wave = nextGrabWave(targets, results, successCap)
      if (wave.length === 0) break
      await runWave(wave, true)
      if (batchWholesaleFailed) break
    }
    releaseGrabbedDay.set(name, dayKey)
    // ===== PR #54 尾部重试（用户 2026-12-04 定版）+ 替补封顶 =====
    // 技术失败移队尾再跑一轮；业务终态不重试；会话级失败不进尾部；
    // 批量整体失败不进尾部；截止前才启动。有成功上限时：已抢满不尾部
    // （防超抢），尾部每波只取还差的个数，抢满即停。
    {
      let techIdx = []
      for (let i = 0; i < targets.length; i++) {
        const r = results[i]
        if (r && !r.success && !r.dryRun && !isGrabTakenFailure(r)) techIdx.push(i)
      }
      if (techIdx.length > 0) {
        const sessionHits = techIdx.filter(i => isGrabSessionFailure(results[i]))
        if (successCap && countGrabSuccess(results) >= successCap) {
          console.log(`[放号抢] ${name} 尾部轮跳过：已抢满上限 ${successCap}（${techIdx.length} 个技术失败留名单）`)
        } else if (batchWholesaleFailed) {
          console.log(`[放号抢] ${name} 尾部轮跳过：批量调用整体失败（${techIdx.length} 个技术失败留名单）`)
        } else if (sessionHits.length > 0) {
          console.log(`[放号抢] ${name} 尾部轮跳过：含会话级失败（${sessionHits.map(i => milestoneSlotLabel(targets[i])).join('、')}），不逐个烧目标，留名单待会话重建`)
        } else if (!releaseGrabBeforeDeadline(name)) {
          console.log(`[放号抢] ${name} 尾部轮跳过：已到开抢截止（${techIdx.length} 个技术失败留名单）`)
        } else {
          releaseMilestone(name, `开抢 尾部 开始 ${techIdx.length}个`)
          let tailOk = 0
          let tailTried = 0
          while (techIdx.length > 0) {
            const need = successCap ? successCap - countGrabSuccess(results) : techIdx.length
            if (need <= 0) break
            if (!releaseGrabBeforeDeadline(name)) break
            const wave = techIdx.slice(0, need)
            techIdx = techIdx.slice(wave.length)
            const before = wave.map(i => results[i])
            const out = await runWave(wave, false)
            tailTried += wave.length
            if (out.wholesaleFailed) {
              // 尾部批量整体失败：不覆盖主轮结果，目标按主轮失败处理（留名单）
              wave.forEach((ti, k) => { results[ti] = before[k] })
              console.log(`[放号抢] ${name} 尾部轮批量调用失败（保留主轮结果）`)
              break
            }
            tailOk += wave.filter(i => results[i].success).length
            if (out.wholesaleFailed) break
          }
          console.log(`[放号抢] ${name} 尾部轮结果：成功 ${tailOk}，仍失败 ${tailTried - tailOk}（留名单）`)
          releaseMilestone(name, `开抢 尾部 结束 成功${tailOk} 失败${tailTried - tailOk}`)
        }
      }
    }
    // 抢满未尝试的替补：终局出名单，归档标 抢满未尝试，不误报失败
    const skippedCap = []
    for (let i = 0; i < targets.length; i++) {
      if (results[i] == null) {
        skippedCap.push(targets[i])
        outcomes.set(targets[i].ucode, RESULT_SKIPPED_CAP)
        releaseTargetStore.remove(releaseMonth, targets[i].ucode, REASON_GRAB_OUTCOME, RESULT_SKIPPED_CAP)
      }
    }
    if (skippedCap.length > 0) {
      console.log(`[放号抢] ${name} 已抢满上限 ${successCap}，${skippedCap.length} 个替补未尝试：${skippedCap.map(t => milestoneSlotLabel(t)).join('、')}`)
    }
    const ok = targets.map((t, i) => ({ t, r: results[i] })).filter(({ r }) => r && r.success)
    const ng = targets.map((t, i) => ({ t, r: results[i] })).filter(({ r }) => r && !r.success)
    // PR #50：终局即时出名单——成功→已订成、业务终态失败（被别人抢走）→
    // 已被抢走，立刻从名单移除并写存档；技术失败只记 outcomes（失败），
    // 条目保留在名单里，窗口结束归档时才出名单（未轮到的标 未执行）。
    const taken = []
    const failedKept = []
    const dryRunDone = []
    for (const { t } of ok) {
      outcomes.set(t.ucode, RESULT_BOOKED)
      releaseTargetStore.remove(releaseMonth, t.ucode, REASON_GRAB_OUTCOME, RESULT_BOOKED)
    }
    for (const { t, r } of ng) {
      if (r.dryRun) {
        // 演练（DRY_RUN）：Validate 通过未提交，终局出名单，归档标演练未提交
        outcomes.set(t.ucode, '演练未提交')
        releaseTargetStore.remove(releaseMonth, t.ucode, REASON_GRAB_OUTCOME, '演练未提交')
        dryRunDone.push({ t, r })
      } else if (isGrabTakenFailure(r)) {
        outcomes.set(t.ucode, RESULT_TAKEN)
        releaseTargetStore.remove(releaseMonth, t.ucode, REASON_GRAB_OUTCOME, RESULT_TAKEN)
        taken.push({ t, r })
      } else {
        outcomes.set(t.ucode, RESULT_FAILED)
        failedKept.push({ t, r })
      }
    }
    // 被抢走单独即时通知一条：窗口还开着，用户可从候选池补指定替代场
    if (taken.length > 0) {
      console.log(`[放号抢] ${name} ${taken.length} 个目标已被抢走，已出名单：${taken.map(({ t }) => milestoneSlotLabel(t)).join('、')}`)
      if (b && chatId) {
        const takenText = taken.map(({ t }) => formatSlotText(t, getPlatformConfig(t.place), { style: 'detail' })).join('\n\n')
        try {
          await b.sendMessage(chatId, `⚠️ *已被别人抢走*\n━━━━━━━━━━━━━━\n${takenText}\n\n已从指定名单移除，窗口内可从候选池补指定替代场。`, { parse_mode: 'Markdown' })
        } catch (e) { console.log(`[放号抢] ${name} 被抢走通知发送失败:`, e.message) }
      }
    }
    if (b && chatId) {
      const okText = ok.map(({ t, r }) => formatSlotText(r.fee?.total != null ? { ...t, totalFee: r.fee.total } : t, getPlatformConfig(t.place), { style: 'detail' })).join('\n\n')
      const takenText = taken.map(({ t, r }) => `${formatSlotText(t, getPlatformConfig(t.place), { style: 'detail' })}\n理由：${escapeMarkdown(String(r.message || '未知'))}`).join('\n\n')
      const ngText = failedKept.map(({ t, r }) => `${formatSlotText(t, getPlatformConfig(t.place), { style: 'detail' })}\n理由：${escapeMarkdown(String(r.message || '未知'))}`).join('\n\n')
      const droppedText = reviewDropped.length ? `\n\n🗑️ 复核剔除 ${reviewDropped.length} 个（已不在最新候选池）：${reviewDropped.map(t => milestoneSlotLabel(t)).join('、')}` : ''
      const skippedText = skippedCap.length ? `\n\n⏭️ 抢满未尝试 ${skippedCap.length} 个（替补未用上）：${skippedCap.map(t => milestoneSlotLabel(t)).join('、')}` : ''
      const dryText = dryRunDone.map(({ t }) => formatSlotText(t, getPlatformConfig(t.place), { style: 'detail' })).join('\n\n')
      const msg = dryRunDone.length
        ? `🧪 *放号演练结果（未提交）*\n━━━━━━━━━━━━━━\n走到 Validate 通过、最后一步之前停下，未产生预订 ${dryRunDone.length} 个\n${dryText}${failedKept.length ? `\n\n❌ 演练未达 Validate ${failedKept.length} 个\n${ngText}` : ''}${droppedText}${skippedText}`
        : `🎯 *放号开抢结果*\n━━━━━━━━━━━━━━\n✅ 成功 ${ok.length} 个\n${okText || '无'}${taken.length ? `\n\n⚠️ 已被抢走 ${taken.length} 个（已出名单）\n${takenText}` : ''}${failedKept.length ? `\n\n❌ 失败 ${failedKept.length} 个（技术失败，保留在名单）\n${ngText}` : ''}${droppedText}${skippedText}`
      try {
        for (const part of core.splitForTelegram(msg)) await b.sendMessage(chatId, part, { parse_mode: 'Markdown' })
      } catch (e) { console.log(`[放号抢] ${name} 结果消息发送失败:`, e.message) }
    }
    console.log(`[放号抢] ${name} 结果：成功 ${ok.length}，被抢走 ${taken.length}，失败(留名单) ${failedKept.length}${skippedCap.length ? `，抢满未尝试 ${skippedCap.length}` : ''}${dryRunDone.length ? `，演练未提交 ${dryRunDone.length}` : ''}`)
    releaseMilestone(name, `开抢 结束 成功${ok.length} 被抢${taken.length} 失败${failedKept.length}${skippedCap.length ? ` 抢满未尝试${skippedCap.length}` : ''} ${formatDurationShort(Date.now() - grabStartedAt)}`)
    // 开抢后静默重扫本平台（PR #55：只刷数据、不再全量推送）
    setTimeout(() => { void requestSilentRescan(name) }, 1000)
  } catch (e) {
    console.log(`[放号抢] ${name} 开抢异常:`, e.message)
    releaseMilestone(name, `开抢 异常 ${e.message}`)
  } finally {
    st.releaseGrabbing = false
  }
}

// 放号窗口预热触发：11:45，调一次 /api/book/prepare，单会话先登录并常驻首个目标的时间选择页
// （放号窗口专用；单点登录限制，同一账号只留一个会话）。
// 预热失败只记日志，开抢时无预热会话则走常规并行路径（12:00 准点）。
async function prepareReleaseTargets(name) {
  const st = runtime[name]
  const platformConfig = config.getPlatform(name)
  if (!st || platformConfig.enabled === false || st.paused) return
  if (st.releasePreparing) return
  const dayKey = jstDateKey(Date.now())
  st.releasePreparing = true
  try {
    // 首个锁定目标（优先级最高）传给预热：常驻会话停在它的时间选择页上；
    // 无锁定目标时预热只登录并常驻 Home。
    const locked = releaseTargets.get(name)
    const firstSlot = locked && locked.dayKey === dayKey && Array.isArray(locked.targets) && locked.targets.length > 0 ? locked.targets[0] : null
    console.log(`[放号预热] ${name} 开始预热单会话（先登录，常驻${firstSlot ? `首个目标的时间选择页（${firstSlot.place} ${firstSlot.date}）` : ' Home'}）`)
    releaseMilestone(name, '预热 开始')
    const r = await callBookingPrepare(name, firstSlot)
    const ok = r && r.success ? 1 : 0
    releasePrepared.set(name, { dayKey, count: ok })
    if (ok) {
      console.log(`[放号预热] ${name} 完成：单会话已常驻${r.timeUrl ? '时间选择页' : ' Home'}`)
    } else {
      console.log(`[放号预热] ${name} 预热失败：${r?.message || '未知'}，开抢时走常规路径`)
    }
  } catch (e) {
    releasePrepared.set(name, { dayKey, count: 0 })
    console.log(`[放号预热] ${name} 预热异常:`, e.message)
  } finally {
    st.releasePreparing = false
  }
}

// 静默窗口里程碑：checkReleaseFlow 每 30s 评估一次，进出只各打一行（PR #30）
function noteQuietWindowMilestone() {
  const on = isReleaseQuietWindow()
  if (!quietWindowTracker.update(on)) return
  releaseMilestone(null, on ? '静默 开' : '静默 关')
}

// 每 30s 轮询：放号日 11:00（RELEASE_SCAN_AT）定向扫描锁定目标，12:00（OPEN_AT）自动开抢。
// 扫描未成功时在 12:00 前每轮都可补扫；开抢当天只执行一次。
// 定向扫描成功后、11:30（周末限定扫描开始）前，还要确认一轮常规全量扫描完成（刷基线）。
function checkReleaseFlow() {
  noteQuietWindowMilestone()
  const now = Date.now()
  const dayKey = jstDateKey(now)
  const p = jstParts(now)
  const curMin = p.h * 60 + p.mi
  for (const name of activePlatformNames()) {
    const rr = getReleaseReminderConfig(name)
    const norm = normalizeReleaseReminder(rr)
    if (!norm) continue
    if (p.d !== norm.day) continue
    const platformConfig = config.getPlatform(name)
    const openMin = getReleaseOpenAtMin(rr)
    // 开抢窗口结束（OPEN_AT+30 分，即 12:30）：指定名单整批归档（逐条带开抢结果）并清空，
    // 每天只执行一次；名单为空时无操作。与自动抢开关无关（关了自动抢也要归档防跨月误用）。
    if (openMin != null && curMin >= openMin + 30 && releaseArchivedDay.get(name) !== dayKey) {
      releaseArchivedDay.set(name, dayKey)
      const outcomes = releaseGrabOutcomes.get(name)
      const archived = releaseTargetStore.archiveWindowEnd(
        getReleaseMonthPrefix(),
        outcomes ? Object.fromEntries(outcomes) : {}
      )
      if (archived.length > 0) {
        console.log(`[放号指定] ${name} 开抢窗口结束，指定名单归档 ${archived.length} 条并清空`)
        releaseMilestone(name, `开抢窗口结束 指定名单归档${archived.length}`)
      }
    }
    if (platformConfig.RELEASE_AUTO_GRAB === false) continue
    const scanMin = getReleaseScanAtMin(rr)
    const prep = releasePrepared.get(name)
    const hasPrepared = prep && prep.dayKey === dayKey && prep.count > 0
    // 提前开抢：有预热会话时 OPEN_AT 前 1 分钟（11:59，30 秒轮询粒度下约提前 30–60 秒）
    // 起抢，未开放由 booking 侧 E-203 原地重试兜住；无预热会话时 OPEN_AT 准点开抢。
    const grabMin = getReleaseGrabMin(openMin, hasPrepared)
    if (grabMin != null && curMin >= grabMin) {
      if (releaseGrabbedDay.get(name) !== dayKey && !runtime[name]?.releaseGrabbing) {
        runReleaseGrab(name).catch(e => console.log(`[放号抢] ${name} 开抢失败:`, e.message))
      }
    } else if (openMin != null && curMin >= 11 * 60 + 45 && curMin < openMin - 1 && (!prep || prep.dayKey !== dayKey) && !runtime[name]?.releasePreparing) {
      // 11:45 预热：单会话先登录+常驻首个目标的时间选择页（放号窗口专用，每天一次）
      prepareReleaseTargets(name).catch(e => console.log(`[放号预热] ${name} 预热失败:`, e.message))
    } else if (curMin >= scanMin && releaseScannedDay.get(name) !== dayKey) {
      runReleaseTargetScan(name).catch(e => console.log(`[放号抢] ${name} 定向扫描失败:`, e.message))
    } else if (releaseScannedDay.get(name) === dayKey && curMin >= scanMin && curMin < RELEASE_WEEKEND_SCAN_START_MIN && releaseFullScanDay.get(name) !== dayKey) {
      // 定向扫描已锁定 → 11:30 切到周末限定扫描之前，保证一轮常规全量扫描完成（刷最新基线）。
      // 优先窗口解除后调度器本就会恢复全量扫描，这里是兜底确认：定向扫描之后已有全量
      // 扫描完成 → 标记不再触发；还没有且扫描器空闲 → 立即补一轮（不挤占 11:45 预热：
      // 本分支只在 11:30 前触发，全量一轮约 3 分钟，11:30 前触发的都在预热前完成）。
      // 补跑失败（scanPlatform 内部记日志、基线不动）时 lastFullScanAt 不更新，下轮重试。
      const st = runtime[name]
      const lockedAt = releaseTargets.get(name)?.at || 0
      if (st && st.lastFullScanAt > lockedAt) {
        releaseFullScanDay.set(name, dayKey)
        releaseMilestone(name, '补全量 完成')
      } else if (st && !st.scanning && !st.releaseScanning && !st.autoBooking && !st.paused && platformConfig.enabled !== false) {
        console.log(`[放号抢] ${name} 定向扫描后补一轮全量扫描（11:30 前刷基线）`)
        const fullScanStartedAt = Date.now()
        releaseMilestone(name, '补全量 开始')
        scanPlatform(name)
          .then(() => releaseMilestone(name, `补全量 完成 ${formatDurationShort(Date.now() - fullScanStartedAt)}`))
          .catch(e => console.log(`[放号抢] ${name} 全量扫描补跑失败:`, e.message))
      }
    }
  }
}

// 场地摘要一行：场地名出现一次，组计数内联（"🎯 西葛西（硬地 ×3 ・ 人工芝 ×13）"），无组只显示场地
function placeSummaryLine(place, slots, platformConfig) {
  const counts = new Map()
  for (const d of slots) {
    const g = sectionGroupOf(d, platformConfig)
    counts.set(g, (counts.get(g) || 0) + 1)
  }
  const cfgGroups = platformConfig?.COURT_GROUPS?.[place]
  const labels = cfgGroups
    ? [...cfgGroups.map(g => g.group), '其他', ''].filter(g => counts.has(g))
    : [''].filter(g => counts.has(g))
  const base = `${placeEmoji(place)} ${placeShort(place)}`
  if (labels.length === 1 && labels[0] === '') return `${base} ×${counts.get('')}`
  return `${base}（${labels.map(g => g ? `${g} ×${counts.get(g)}` : `其他 ×${counts.get(g)}`).join(' ・ ')}）`
}

// 放号窗口内的推送只保留周末/祝日（数据量小）；diff 基线（lastSet）仍用全量，
// 否则窗口内大量平日 slot 会被当成"减少"，窗口结束后又当成"新增"重复推送。
// 返回实际推送条数（PR #54，C3）：weekendOnly 过滤后真正发出的 slot 数——
// 调用方（手动扫描的状态消息收尾）以此判「有结果」，不再按过滤前数量误判
// （放号窗口内只有平日时段时实际零推送，旧口径会误报 results 删掉状态消息）。
// 其余调用方忽略返回值，行为不变。
async function sendTelegram(data, version, title = '🆕 可预约（点击直接预约）', options = {}) {
  const { weekendOnly = false } = options
  const grouped = groupSlotsByPlatform(data)
  let sentCount = 0

  for (const [platform, slots] of grouped) {
    const maxPush = config.getEffective('MAX_PUSH', platform) || 100
    const botInstance = getBotForPlatform(platform)
    const chatId = getPlatformChatId(platform)
    if (!botInstance || !chatId) {
      console.log(`[通知] ${platform} 未配置 Bot Token 或 Chat ID，跳过`)
      continue
    }
    const platformConfig = config.getPlatform(platform)
    const picked = weekendOnly ? slots.filter(d => isWeekendOrHoliday(d)) : slots
    // 优先档（用户 2026-12-11）：周末/祝日全天 + 平日 19:00 起——永远置顶
    // 直接铺按钮、不折叠、不受 MAX_PUSH 截断；其余才按场地折叠
    const isPriority = d => isWeekendOrHoliday(d) || String(d.start || d.time || '') >= '19:00'
    const priority = sortWeekendOrHolidayFirst(picked.filter(isPriority))
    const others = sortSlots(picked.filter(d => !isPriority(d)))
      .slice(0, Math.max(0, maxPush - priority.length))
    const list = [...priority, ...others]
    if (list.length === 0) continue
    const placeHeader = (place, n) => title
      ? `${title}\n━━━━━━━━━━━━━━\n${placeEmoji(place)} ${placeShort(place)}（${n} 个）`
      : ''

    if (priority.length > 0) {
      await sendBookButtons(botInstance, chatId, priority,
        title ? `${title}\n━━━━━━━━━━━━━━\n⭐ 周末/祝日 + 平日 19 点起（${priority.length} 个）` : '')
    }

    // 其余按场地分组（空位多的场地一个"查看空位"按钮）
    const byPlace = new Map()
    for (const d of others) {
      if (!byPlace.has(d.place)) byPlace.set(d.place, [])
      byPlace.get(d.place).push(d)
    }
    const places = [...byPlace.keys()]
    for (const p of places.filter(p => byPlace.get(p).length <= MAX_INLINE_BUTTONS)) {
      const pSlots = byPlace.get(p)
      await sendBookButtons(botInstance, chatId, sortWeekendOrHolidayFirst(pSlots), placeHeader(p, pSlots.length))
    }

    const collapsed = places.filter(p => byPlace.get(p).length > MAX_INLINE_BUTTONS)
    if (collapsed.length > 0) {
      const restRows = collapsed.map(p => placeSummaryLine(p, byPlace.get(p), platformConfig))
      const restButtons = collapsed.map(p => [{
        text: `🔍 ${placeShort(p)}（${byPlace.get(p).length}）查看空位`,
        callback_data: `viewplace_${storePushSnapshot({
          platform,
          place: p,
          slots: byPlace.get(p),
          rawCells: (runtime[platform]?.rawCells || []).filter(s => s.place === p)
        })}`
      }])
      await botInstance.sendMessage(
        chatId,
        title ? `${title}\n━━━━━━━━━━━━━━\n${restRows.join('\n')}` : restRows.join('\n'),
        { reply_markup: { inline_keyboard: restButtons } }
      )
    }

    // 本轮推送空位多于阈值 → 附一键开关「这批推送」按钮
    await maybeSendPushToggle(botInstance, chatId, list)
    sentCount += list.length
  }
  return sentCount
}

// 申込期間外汇总文案（用户 2026-12-06 补定，同日改短定版）：逐条静默之外，
// 每轮另发一条汇总，提醒旧推送里的按钮已失效。按日期去重升序：单日一行、
// 带星期（MM.DD（周X），与 formatSlotText 一致）；多日并在一行——日期只写
// MM.DD、以「、」连接、不带星期。不带空位计数、不带总数行。
function buildPeriodClosedSummary(slots) {
  const dates = [...new Set((slots || []).filter(d => d && d.date).map(d => d.date))].sort()
  if (dates.length === 0) return ''
  if (dates.length === 1) {
    const label = formatDateDisplayFromIso(dates[0]) || dates[0]
    return `🕐 ${label}预约已过期（申込期間外）`
  }
  const mmdd = dates.map(date => date.slice(5).replace('-', '.'))
  return `🕐 ${mmdd.join('、')} 预约已过期（申込期間外）`
}

// 汇总发送：与 sendRemovedTelegram 相同的 bot/chat 路由；同平台只发一条。
// 发送失败只记一行日志，不影响扫描主流程。
async function sendPeriodClosedSummary(data) {
  const grouped = groupSlotsByPlatform(data)
  for (const [platform, slots] of grouped) {
    const botInstance = getBotForPlatform(platform)
    const chatId = getPlatformChatId(platform)
    if (!botInstance || !chatId) {
      console.log(`[通知] ${platform} 未配置 Bot Token 或 Chat ID，跳过`)
      continue
    }
    const msg = buildPeriodClosedSummary(slots)
    if (!msg) continue
    try {
      await botInstance.sendMessage(chatId, msg)
    } catch (e) {
      console.log(`[通知] ${platform} 申込期間外汇总发送失败: ${e.message}`)
    }
  }
}

async function sendRemovedTelegram(data, options = {}) {
  const { weekendOnly = false } = options
  const grouped = groupSlotsByPlatform(data)

  for (const [platform, slots] of grouped) {
    const botInstance = getBotForPlatform(platform)
    const chatId = getPlatformChatId(platform)
    if (!botInstance || !chatId) {
      console.log(`[通知] ${platform} 未配置 Bot Token 或 Chat ID，跳过`)
      continue
    }
    const picked = weekendOnly ? slots.filter(d => isWeekendOrHoliday(d)) : slots
    if (picked.length === 0) continue
    const maxPush = config.getEffective('MAX_PUSH', platform) || 100
    const msg = sortSlots(picked).slice(0, maxPush)
      .map(d => `⚠️ 已被预约\n${formatSlotText(d, getPlatformConfig(d.place))}`)
      .join('\n\n')
    for (const part of core.splitForTelegram(msg)) {
      await botInstance.sendMessage(chatId, part)
    }
  }
}

// ========================
// 调用 booking-service
// ========================
async function callBookingService(slotData, platformName) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ platform: platformName, slot: slotData })
    const req = http.request(`${BOOKING_HOST}/api/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve({ success: false, message: data }) }
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// 调用 booking-service 预热：单会话先登录+常驻首个目标的时间选择页
// （传 slot；无 slot 时常驻 Home）。放号窗口专用。
// prepare 含登录，耗时较长，超时 120s。
async function callBookingPrepare(platformName, slot) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(slot ? { platform: platformName, slot } : { platform: platformName })
    const req = http.request(`${BOOKING_HOST}/api/book/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeout: 120000
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve({ success: false, message: data }) }
      })
    })
    req.on('timeout', () => { req.destroy(new Error('prepare 超时（120s）')) })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// 调用 booking-service 批量抢场（放号窗口：单会话顺序抢）：一次发去全部锁定目标，
// booking-service 内逐批抢。整轮最长约 31 分钟（11:59 起，12:30 截止），超时 40 分钟
//（与 booking-service 的 server.requestTimeout 对齐，避免一边先超时、另一边还在抢）。
async function callBookingServiceBatch(slots, platformName) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ platform: platformName, slots })
    const req = http.request(`${BOOKING_HOST}/api/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeout: 40 * 60 * 1000
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve({ success: false, message: data }) }
      })
    })
    req.on('timeout', () => { req.destroy(new Error('批量抢场超时（40 分钟）')) })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// ========================
// 手动 /run（Telegram /run、POST /api/run）
// ========================
// /run 状态消息收尾（PR #53）：telegram-bot 发的「⏳ 正在抓取最新数据...」
// 状态消息随 /api/run 带 { chatId, messageId } 过来；本次 run 的平台全部
// 执行完后统一收尾——有结果删状态消息、全无结果原地编辑为暂无可预约、
// 有失败编辑为失败提示。同组平台共用同一 bot（telegram-bot 按 bot 分组），
// 故用组内任一平台的 bot 身份编辑/删除即是发消息的同一账号。
// /run 已改为即时推送现势（见下方 runManualPush），收尾仍走这套组机制，
// 只是从「等一轮扫描」变成秒级完成。
const manualRunStatus = createManualRunStatusRegistry({
  failsafeMs: 30 * 60 * 1000, // 完成回报万一丢失，30 分钟强制收尾，不留永远转圈的消息
  finalize: async (group) => {
    const b = getBotForPlatform(group.botPlatform)
    if (!b) return
    if (group.anyResults) {
      // 结果推送已另发完：删掉状态消息即可，删除失败静默忽略
      await b.deleteMessage(group.chatId, group.messageId).catch(() => {})
      return
    }
    const text = group.anyError
      ? `❌ *抓取失败*\n━━━━━━━━━━━━━━\n请稍后再试 /run`
      : `📭 *暂无可预约*\n━━━━━━━━━━━━━━\n可以稍后再试 /run`
    try {
      await b.editMessageText(text, {
        chat_id: group.chatId,
        message_id: group.messageId,
        parse_mode: 'Markdown'
      })
    } catch {
      // 编辑失败才回退到另发一条（旧行为）
      await b.sendMessage(group.chatId, text, { parse_mode: 'Markdown' }).catch(() => {})
    }
  }
})


// ========================
// /run 即时推送（用户 2026-12-06 晚定，取代原手动全量扫描）
// ========================
// 后台扫描一直在实时算，/run 不再真的重扫一轮（江户川一轮约 2 分半）：
// 直接把最近一轮已完成扫描的当前全量空位（currentSlotMap 现势）按既有
// 全量版式立刻推给用户；某平台正在扫描中就用它上一轮完成的状态，不等
// 它扫完。内容仍是全量——不按自动新增推送的平台时段分流过滤（分流只管
// 自动新增推送这一条链）。
// 与 #53/#54 的取舍：即时推送只读现势、不置 scanning 标志、不碰基线，
// 与背景扫描/开抢/预约都没有冲突面，原 #54 的忙碌排队（deferred run）
// 随之取消——点了就出结果，不再有「已排队」回执；#53 的状态消息组保留
// 不变，只是现在秒级收尾（有结果删消息、全无结果改暂无、失败改失败提示）。
// 结果判定沿用 C3 口径：按 sendTelegram 实际推送条数判 results/empty
// （放号窗口内 weekendOnly 把平日全滤掉时现势非空也按 empty 收尾）。
async function runManualPush(platformName, options = {}) {
  const { releaseReminder = false, statusGroup = null } = options
  // 状态消息组收尾回报：results=已推送结果 / empty=无结果 / error=失败
  let outcome = 'error'
  try {
    const current = [...currentSlotMap.values()].filter(s => s.platform === platformName)
    // 合成处先剔除预订记录已命中的空位（自家刚订成的不能再当现势推出）
    const slots = await evictBookedFromRunSlots(current, platformName)
    console.log(`[手动] ${platformName} 即时推送当前空位 ${slots.length} 个`)
    const weekendOnly = releaseReminder || inReleaseWindow(platformName)
    const title = releaseReminder ? '⏰ 放号 · 周末/祝日空位（到点再点预约）' : undefined
    const b = getBotForPlatform(platformName)
    const chatId = getPlatformChatId(platformName)
    const sentCount = slots.length > 0
      ? await sendTelegram(slots, Date.now(), title, { weekendOnly })
      : 0
    if (sentCount > 0) {
      outcome = 'results'
    } else if (statusGroup) {
      // 带状态消息组：不在这里另发「暂无可预约」，等全组完成时统一收尾
      outcome = 'empty'
    } else if (b && chatId) {
      await b.sendMessage(
        chatId,
        releaseReminder
          ? `📭 *窗口内暂无周末/祝日空位*\n━━━━━━━━━━━━━━\n继续按间隔自动重扫`
          : `📭 *暂无可预约*\n━━━━━━━━━━━━━━\n可以稍后再试 /run`,
        { parse_mode: 'Markdown' }
      )
      outcome = 'empty'
    } else {
      outcome = 'empty'
    }
  } catch (e) {
    console.log(`[手动] ${platformName} 即时推送失败:`, e.message)
    outcome = 'error'
  } finally {
    // 先回报本平台完成，再排空可能排队的静默重扫（与旧手动扫描同钩子）
    if (statusGroup) await manualRunStatus.complete(statusGroup, platformName, outcome)
    await drainSilentRescan(platformName)
  }
}

// 手动请求入口：守卫口径与旧版一致（平台不存在→error、停用→empty、
// 无 adapter→error、无目标场地→empty，带组时都回报完成）；守卫通过后
// 不再排队、不再重扫，直接即时推送现势——平台正在扫描/auto-book 也照推
// （用的是上一轮完成的状态）。
async function requestManualScan(platformName, options = {}) {
  const { statusGroup = null } = options
  const skip = async (outcome) => {
    if (statusGroup) await manualRunStatus.complete(statusGroup, platformName, outcome)
  }
  const st = runtime[platformName]
  if (!st) { await skip('error'); return }
  const platformConfig = config.getPlatform(platformName)
  if (platformConfig.enabled === false) { await skip('empty'); return }
  const adapter = loadPlatform(platformName)
  if (!adapter) { await skip('error'); return }
  if (!platformConfig.TARGET_PLACE?.length) { await skip('empty'); return }
  await runManualPush(platformName, options)
}

// ========================
// 订后静默重扫（PR #55）
// ========================
// 预约成功后刷一次全量数据，但零推送：走 scanPlatform 的 silent 模式——
// 基线/currentSlotMap/候选池/指定名单同步与常规扫描完全一致地更新，
// 刚订掉场次的消失被基线直接吸收（下一轮常规扫描不再产生多余 diff）。
// 与用户 /run 是两条路：/run 即时推送现势、不更新基线；静默重扫更新数据、零推送。
// 短时合并：平台忙时只排一个（见 silent-rescan.js），执行中再触发最多
// 补跑一次，被合并的触发打一行短日志。
// monitor 侧忙碌口径（PR #58）：扫描/放号扫描/开抢/自动预约四项（含
// releaseGrabbing——此前静默侧漏了它，开抢尾声可能与静默扫描并发一轮）。
function isMonitorSideBusy(st) {
  return !!(st && (st.scanning || st.releaseScanning || st.releaseGrabbing || st.autoBooking))
}

async function requestSilentRescan(platformName) {
  const st = runtime[platformName]
  if (!st) return
  const platformConfig = config.getPlatform(platformName)
  if (platformConfig.enabled === false) return
  const adapter = loadPlatform(platformName)
  if (!adapter) return
  if (!platformConfig.TARGET_PLACE?.length) return

  const busy = isMonitorSideBusy(st)
  const decision = silentRescanTracker.request(platformName, busy)
  if (decision === 'merged') {
    console.log(`[静默重扫] ${platformName} 合并（已有排队/执行中的重扫）`)
    return
  }
  if (decision === 'queued') {
    console.log(`[静默重扫] ${platformName} 已排队（任务进行中，结束后执行）`)
    return
  }
  await scanPlatform(platformName, { silent: true })
}

// 任务结束后，若期间有静默重扫排队且平台已空闲 → 补跑一次
async function drainSilentRescan(platformName) {
  const st = runtime[platformName]
  if (!st || !silentRescanTracker.isQueued(platformName)) return
  if (isMonitorSideBusy(st)) return
  if (!silentRescanTracker.takeQueued(platformName)) return
  console.log(`[静默重扫] ${platformName} 执行排队的静默重扫`)
  await scanPlatform(platformName, { silent: true })
}

// ========================
// 扫描联动同步（PR #56，C 变体）
// ========================
// 江户川扫描 diff 出现空位消失 → 可能有人刚在官网订走，联动 booking 的
// 官网同步提前对账一次（常规同步 30 分钟一轮，官网侧变更落盘太慢）。
// removed 在此处已剔除 hole 区域（PR #54 沿用上轮数据），不会误触发；
// 节流（10 分钟/最多 3 次每小时）与放号保护窗在 linked-sync.js 与下方
// 守卫里，命中即静默跳过（不排队、不补发）。触发不阻塞扫描，结果只记
// 一行日志；booking 占用时 sync 自行跳过并回 success:false，不绕过。
function maybeTriggerLinkedSync(name, removedCount) {
  if (name !== 'edogawa' || removedCount <= 0) return
  if (isLinkedSyncBlocked(getReleaseReminderConfig(name))) return
  if (!linkedSyncGate.tryAcquire()) return
  void (async () => {
    const r = await requestLinkedSync(BOOKING_HOST)
    if (r.success) {
      console.log(`[联动同步] edogawa 消失 ${removedCount} 条 → 官网同步完成（官网 ${r.siteCount} 条，新增 ${r.added}，删除 ${r.removed}，回填 ${r.backfilled}）`)
    } else {
      console.log(`[联动同步] edogawa 消失 ${removedCount} 条 → 官网同步未执行：${r.message || '未知原因'}`)
    }
  })()
}

// ========================
// 扫描（单平台）
// ========================

/**
 * 自动预约：只针对当前扫描到的平台（st.autoBooking 守卫，只暂停本平台）。
 * 语义保持原样：需 global.AUTO_BOOK=true，平台显式 false 可关闭。
 */
async function autoBookPlatform(name, added, platformConfig, trace) {
  const st = runtime[name]
  if (config.global.AUTO_BOOK !== true || st.autoBooking) return
  if ('AUTO_BOOK' in platformConfig && !platformConfig.AUTO_BOOK) {
    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] AUTO_BOOK ${name} 已关闭`)
    return
  }
  const autoCandidates = core.filterSlotsAuto(added, platformConfig)
  if (autoCandidates.length === 0) {
    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] AUTO_BOOK 无匹配项`)
    return
  }

  const now = Date.now()
  const validCandidates = autoCandidates.filter(d => {
    const startDate = parseSlotStartDateTimeSafe(d)
    if (!startDate) return false
    const diffMin = (startDate.getTime() - now) / 60000
    if (diffMin < 20) return false
    const dayKey = parseSlotDayKey(d)
    if (dayKey && autoBookedDayKeys.has(dayKey)) return false
    if (autoBookedUIDs.has(d.uid)) return false
    return true
  })

  if (validCandidates.length === 0) {
    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] AUTO_BOOK 筛选后无候选`)
    return
  }

  const targets = core.autoPickTargets(validCandidates, autoBookedUIDs, autoBookedDayKeys)
  if (targets.length === 0) return

  console.log(
    `[MONITOR][${name.toUpperCase()}][${trace}] AUTO_BOOK 准备预约 ${targets.length} 个：`,
    targets.map(d => `${d.place} ${d.time}`).join(' · ')
  )

  st.autoBooking = true
  try {
    const bookedFees = new Map()
    const remainderResults = []
    for (const target of targets) {
      const result = await callBookingService(target, name)
      if (result.success) {
        if (result.fee?.total != null) bookedFees.set(target.ucode, result.fee.total)
        const dayKey = parseSlotDayKey(target)
        if (dayKey) autoBookedDayKeys.add(dayKey)
        autoBookedUIDs.add(target.uid)
        saveAutoBooked()
        cleanupAfterBooked(target)
      } else if (Array.isArray(result.remainders) && result.remainders.length > 0) {
        remainderResults.push(result.remainders)
      }
    }

    const abBot = getBotForPlatform(name)
    const abChat = getPlatformChatId(name)
    if (!abBot || !abChat) {
      console.log(`[AUTO_BOOK] ${name} 未配置 Bot Token，跳过通知`)
    } else {
      await abBot.sendMessage(
        abChat,
        `🎉 *自动预约成功！*\n━━━━━━━━━━━━━━\n` +
        targets.map(d => formatSlotText(
          bookedFees.has(d.ucode) ? { ...d, totalFee: bookedFees.get(d.ucode) } : d,
          getPlatformConfig(d.place),
          { showBike: true, showFee: true, style: 'detail' }
        )).join('\n\n'),
        { parse_mode: 'Markdown' }
      )
    }

    // 覆盖校验失败带回的余段：登记并带预约按钮推给用户点选（只推不自动订）
    if (abBot && abChat) {
      for (const rems of remainderResults) {
        await pushRemainderSlots(abBot, abChat, rems)
          .catch(e => console.log('[AUTO_BOOK] 余段推送失败:', e.message))
      }
    }

    // 预约成功后只静默重扫本平台（PR #55：只刷数据、不再全量推送）
    setTimeout(() => { void requestSilentRescan(name) }, 1000)
  } catch (e) {
    for (const d of targets) {
      autoBookedUIDs.add(d.uid)
    }
    saveAutoBooked()
    const abBot = getBotForPlatform(name)
    const abChat = getPlatformChatId(name)
    if (abBot && abChat) {
      await abBot.sendMessage(
        abChat,
        `❌ *自动预约失败*\n━━━━━━━━━━━━━━\n` +
        targets.map(d => formatSlotText(d, getPlatformConfig(d.place), { style: 'detail' })).join('\n\n') +
        `\n\n🧨 ${escapeMarkdown(e.message)}`,
        { parse_mode: 'Markdown' }
      )
    }
  } finally {
    st.autoBooking = false
  }
}

// 周末限定扫描模式里程碑：只在模式切换的那一轮打一行（PR #30）。
// 非放号日 weekendScan 恒 false、tracker 恒不变，不会误打。
function noteWeekendScanMode(name, weekendScan) {
  let tr = weekendScanModeTrackers.get(name)
  if (!tr) { tr = createTransitionTracker(); weekendScanModeTrackers.set(name, tr) }
  if (!tr.update(weekendScan)) return
  releaseMilestone(name, weekendScan ? '周末模式 开' : '周末模式 关')
}

/**
 * 扫描单个平台：
 * - st.scanning/st.autoBooking 守卫防同平台重叠（auto-book 进行中只暂停本平台）
 * - 只更新本平台在 lastSet / currentData / currentSlotMap 里的切片
 * - firstRun / PUSH_ON_INIT / diff / auto-book 全部平台内隔离
 * - 异常只记日志，不影响本平台下个周期与其它平台
 */
async function scanPlatform(name, options = {}) {
  const { forcePush = false, silent = false } = options
  const trace = createTrace()
  const st = runtime[name]
  if (!st) return
  if (st.scanning || st.autoBooking || st.releaseScanning) {
    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] SKIP 扫描/auto-book/放号扫描进行中，跳过`)
    return
  }
  const platformConfig = config.getPlatform(name)
  if (platformConfig.enabled === false) return
  const adapter = loadPlatform(name)
  if (!adapter) return
  if (!platformConfig.TARGET_PLACE?.length) return

  st.scanning = true
  const scanStart = Date.now()
  try {
    // 放号日周末限定窗口（11:30–12:30）：常规扫描只查周末/祝日——适配器层跳过
    // 平日 some 格的 Next 批次，本轮 filtered 天然只有周末/祝日；下方合并/基线
    // 只替换周末切片，平日状态原样保留（PR #11 红线）。非放号日/窗口外恒 false，
    // 走与改造前完全一致的全量路径。
    const weekendScan = isReleaseWeekendOnlyScanWindow(name)
    noteWeekendScanMode(name, weekendScan)
    const slots = await adapter.fetchSlots(platformConfig, weekendScan ? { weekendOnly: true } : {})
    st.rawCells = weekendScan
      ? [...st.rawCells.filter(c => !isWeekendOrHoliday(c)), ...(Array.isArray(adapter.rawCells) ? adapter.rawCells : [])]
      : (Array.isArray(adapter.rawCells) ? adapter.rawCells : [])
    if (weekendScan) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 周末/祝日限定扫描（放号日 11:30–12:30 窗口）`)
    }

    const enriched = enrichSlots(slots, name, platformConfig)
    let filtered = core.filterSlotsByConfig(enriched, platformConfig)

    // 扫描批次缺口（PR #54，复盘 C1）：适配器补跑后仍失败的批次区域 = 本轮
    // 「未知」(hole)，不是「空」——把上轮已知 slot 沿用到本轮 filtered，
    // 于是 diff/基线/候选池都不会把 hole 区域的旧场次当消失；#52 判定另经
    // holePairs 显式标记 uncovered（见 syncRemoveTakenDesignated 调用处）。
    // 同批连续失败达 3 轮的区域由适配器报 chronicNew（每条 streak 只报一次），
    // 这里发一条 Telegram 提醒（怀疑官网结构变化、需人工看），不逐轮发。
    const batchReport = adapter.lastBatchReport || null
    // 申込期間外设施日（本轮 adapter 从按天页模型明确标记的「－」——该设施
    // 该日 cell 全为 Status 'time-over'）：下方消失分类用。lastClosedDays
    // 为 null/缺失（无此能力的平台、本轮未扫）时集合为空，消失一律照常
    // 按「已被预约」处理，绝不从消失本身推断申请期结束。
    const closedDaySet = new Set(
      (Array.isArray(adapter.lastClosedDays) ? adapter.lastClosedDays : [])
        .map(cd => `${cd.place}|${cd.date}`)
    )
    let holePairs = null
    if (batchReport && Array.isArray(batchReport.holes) && batchReport.holes.length > 0) {
      holePairs = new Set()
      for (const h of batchReport.holes) {
        for (const pr of h.pairs || []) holePairs.add(`${pr.place}|${pr.date}`)
      }
      const have = new Set(filtered.map(d => d.ucode))
      const carried = []
      for (const s of currentSlotMap.values()) {
        if (s.platform !== name) continue
        if (!holePairs.has(`${s.place}|${s.date}`)) continue
        if (have.has(s.ucode)) continue
        carried.push(s)
      }
      if (carried.length > 0) {
        filtered = filtered.concat(carried)
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 扫描批次缺口 ${holePairs.size} 个场馆日（未知），沿用上轮数据 ${carried.length} 条`)
      }
    }
    if (batchReport && Array.isArray(batchReport.chronicNew) && batchReport.chronicNew.length > 0) {
      const desc = batchReport.chronicNew
        .map(h => [...new Set((h.pairs || []).map(pr => `${pr.place} ${pr.date}`))].join('、'))
        .join('；')
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 扫描批次连续 3 轮失败：${desc}`)
      const b = getBotForPlatform(name)
      const chatId = getPlatformChatId(name)
      if (b && chatId) {
        try {
          await b.sendMessage(chatId, `⚠️ *扫描批次连续失败*\n━━━━━━━━━━━━━━\n${desc} 的空位查询已连续多轮失败（补跑未恢复），官网结构可能有变，请人工检查。\n受影响时段按「未知」处理：不会误判消失、不会误删指定。`, { parse_mode: 'Markdown' })
        } catch (e) { console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 批次连续失败提醒发送失败:`, e.message) }
      }
    }

    // 残缺扫描防护：结果比基线暴跌过半（基线 ≥20）时多半是站点故障/残缺结果
    // （2026-11-25 江户川 504 一轮打成 0 个，基线被清空后下一轮 +228 全量误推）。
    // 第 1 轮可疑 → 跳过本轮：不更新 lastSet/currentSlotMap、不推送，下一轮恢复后自然无变化；
    // 连续第 2 轮仍暴跌 → 接受为真实变化（如大批空位真的同时消失），避免永久卡住基线。
    // 周末限定扫描时按切片口径比较：基线只取周末/祝日 uid 数（平日本轮没扫，不参与）。
    const prevBaselineCount = weekendScan ? countWeekendUids(st.lastSet) : st.lastSet.size
    if (!st.firstRun && isSuspiciousScanDrop(prevBaselineCount, filtered.length)) {
      st.suspectDropStreak = (st.suspectDropStreak || 0) + 1
      if (st.suspectDropStreak < 2) {
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 可疑扫描：空位 ${prevBaselineCount} → ${filtered.length}（暴跌过半），跳过本轮不更新基线 · ${formatDuration(Date.now() - scanStart)}`)
        return
      }
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 连续 ${st.suspectDropStreak} 轮空位暴跌（基线 ${prevBaselineCount} → ${filtered.length}），接受为真实变化`)
    }
    st.suspectDropStreak = 0

    // 放号窗口内推送只保留周末/祝日（diff 仍用全量 filtered，避免窗口前后重复推/误报减少）；
    // 周末限定扫描时结果本身已只有周末/祝日，推送口径一致（两窗口叠加不冲突）。
    const weekendOnly = inReleaseWindow(name) || weekendScan

    // 合并全局状态：先删本平台旧切片再并入（同步块，await 之间原子）。
    // 周末限定扫描只删本平台的周末/祝日条目，平日条目保留——窗口内平日预约
    // 按钮照常可查（/api/slot 走 currentSlotMap），12:30 后全量扫描干净接管。
    const newMap = new Map(currentSlotMap)
    for (const key of [...newMap.keys()]) {
      const entry = newMap.get(key)
      if (entry.platform !== name) continue
      if (weekendScan && !isWeekendOrHoliday(entry)) continue
      newMap.delete(key)
    }
    for (const d of filtered) newMap.set(d.ucode, d)
    currentSlotMap = newMap
    currentData = weekendScan
      ? currentData.filter(s => !(s.platform === name && isWeekendOrHoliday(s))).concat(filtered)
      : currentData.filter(s => s.platform !== name).concat(filtered)
    currentVersion = Date.now()
    if (!weekendScan) st.lastFullScanAt = Date.now()

    // 基线推进：全量 = 本轮全部 uid；周末限定 = 平日 uid 保留 + 本轮周末 uid（切片合并）
    const { nextUids, removedUids } = mergeScanBaseline(st.lastSet, filtered, { weekendOnly: weekendScan })

    // 放号候选池随扫描刷新（PR #40）：走到这里 = 本轮扫描成功且通过暴跌防护
    // （可疑跳过轮在上方已 return、失败轮走 catch，都不会刷新——PR #11 红线）。
    // 仅对配置了 RELEASE_REMINDER 的平台（江户川）生效；刷新失败只记日志不拖垮扫描。
    if (normalizeReleaseReminder(getReleaseReminderConfig(name))) {
      try { refreshReleasePoolFromScan(name, filtered, enriched, weekendScan) }
      catch (e) { console.log(`[放号指定] ${name} 候选池随扫描刷新失败:`, e.message) }
      // 指定名单同步清理（PR #52）：与池子刷新同一信任门槛；失败只记日志
      // hole 区域（PR #54）经 holePairs 显式传下去：命中条目 uncovered，计数冻结
      try { syncRemoveTakenDesignated(name, filtered, weekendScan, holePairs) }
      catch (e) { console.log(`[放号指定] ${name} 指定名单同步清理失败:`, e.message) }
    }

    // 本平台首次运行：PUSH_ON_INIT 独立处理（静默模式只落基线、不推送）
    if (st.firstRun) {
      st.firstRun = false
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 首次运行 ${filtered.length} 空位 · ${formatDuration(Date.now() - scanStart)}`)
      // 首次运行推送（2026-12-06 06:38 用户改回：启动时还是推一下全量；
      // 01:06 曾关掉、06:38 恢复原 PUSH_ON_INIT 行为）
      if (!silent && config.getEffective('PUSH_ON_INIT', name) !== false) {
        if (filtered.length > 0) {
          await sendTelegram(filtered, currentVersion, undefined, { weekendOnly })
        } else {
          await sendNoSlotsMessageFor(name)
        }
      }
      st.lastSet = nextUids
      saveLastSets()
      return
    }

    const added = filtered.filter(d => !st.lastSet.has(d.uid))
    const removed = removedUids.map(k => {
      const [place, court, date, time] = k.split('_')
      return { platform: name, place, court, date, time, uid: k }
    })

    // 静默移出（用户 2026-12-06 定）：消失原因不是被订走、而是「滑出扫描窗口」
    // （江户川 SCAN_START_OFFSET 使窗口起点随日期滑动，零点一过整批掉出，2026-12-06
    // 00:04 一轮误发 15 条）或「时段已经开始」的空位，不发「已被预约」、不计 removed
    // 统计、不触发联动同步；基线推进与持续推送注销仍按 removed 全量处理。
    const scanOffsetDays = Number(config.getEffective('SCAN_START_OFFSET', name)) > 0
      ? Number(config.getEffective('SCAN_START_OFFSET', name)) : 0
    const windowStartKey = scanOffsetDays > 0 ? jstDateKey(Date.now() + scanOffsetDays * 86400000) : null
    const isAgedOut = (r) => {
      if (windowStartKey && r.date && r.date < windowStartKey) return true
      const startH = parseInt(String(r.time || '').split('-')[0], 10)
      if (Number.isFinite(startH) && r.date) {
        const startTs = Date.parse(`${r.date}T${String(startH).padStart(2, '0')}:00:00+09:00`)
        if (Number.isFinite(startTs) && startTs <= Date.now()) return true
      }
      return false
    }
    const agedOut = removed.filter(isAgedOut)

    // 重切块静默（2026-12-06 凌晨实证）：合并口径变化（经典最长合并→prefer 切块、
    // 或 MERGE_PREFER_HOURS 改值）会把同一批空位切成不同形状，旧形状整批「消失」、
    // 新形状整批「新增」——01:20 一轮误发 40 条「已被预约」+ 一批假新增推送。
    // 判据：消失块的每个小时仍被当前空位（同场地同日、不限面）覆盖 → 只是换了
    // 切法，不是被订走；新增块的每个小时此前已被基线块覆盖 → 不是真新出现。
    // 只静默通知面：removed 侧不计统计/不触发联动（与 agedOut 同），added 侧仅
    // 过滤推送名单（持续推送登记与 auto-book 照常）。代价：同场地同小时恰好被
    // 别的面顶替的真实订走会漏报一次——可接受。
    const hourRange = (t) => {
      const m = String(t || '').split('-')
      if (m.length !== 2) return null
      const a = parseInt(m[0], 10)
      const b = parseInt(m[1], 10)
      return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, b] : null
    }
    const coveredBy = (place, date, range, ranges) => {
      if (!range) return false
      for (let h = range[0]; h < range[1]; h++) {
        if (!ranges.some(([a, b]) => a <= h && h + 1 <= b)) return false
      }
      return true
    }
    const currentRanges = new Map()
    for (const s of filtered) {
      const r = hourRange(s.time)
      if (!r) continue
      const k = `${s.place}|${s.date}`
      if (!currentRanges.has(k)) currentRanges.set(k, [])
      currentRanges.get(k).push(r)
    }
    const isResegmented = (r) => coveredBy(r.place, r.date, hourRange(r.time), currentRanges.get(`${r.place}|${r.date}`) || [])
    const resegRemoved = removed.filter(r => !isAgedOut(r) && isResegmented(r))
    const realRemoved = removed.filter(r => !isAgedOut(r) && !isResegmented(r))
    if (agedOut.length > 0) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 静默移出 ${agedOut.length} 个（滑出窗口/已开始，不发减少通知）`)
    }
    if (resegRemoved.length > 0) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 静默移出 ${resegRemoved.length} 个（重切块，空位仍在，不发减少通知）`)
    }
    // 申込期間外静默（2026-12-06 实证）：申请期结束时官网把整日关成「－」，
    // 该设施日的空位整批消失（15:00 关 12/7 → 15:06 一轮误发 17 条「已被
    // 预约」）。只有本轮 adapter 明确标记的设施日才归此类：不发减少通知、
    // 记一行静默日志。这类消失是真消失——removed 统计与联动同步（#56）
    // 仍按 realRemoved 全量处理，持续推送注销也仍走 removed 全量。
    const periodClosedRemoved = closedDaySet.size > 0
      ? realRemoved.filter(r => closedDaySet.has(`${r.place}|${r.date}`))
      : []
    const notifyRemoved = periodClosedRemoved.length > 0
      ? realRemoved.filter(r => !closedDaySet.has(`${r.place}|${r.date}`))
      : realRemoved
    if (periodClosedRemoved.length > 0) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 静默移出 ${periodClosedRemoved.length} 个（申込期間外，不发减少通知）`)
    }
    // 减少通知只报「实际推给用户过」的场次（用户 2026-12-06 晚定）：从未推过
    // 的场次消失时同样静默。申込期間外已在上面先行分类摘出、走自己的汇总，
    // 本过滤只作用于 notifyRemoved，两条路径互不影响。
    const { reported: notifyRemovedPushed, silenced: unpushedRemoved } = filterRemovedToPushed(notifyRemoved)
    if (unpushedRemoved.length > 0) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 静默移出 ${unpushedRemoved.length} 个（未推送过，不发减少通知）`)
    }
    const baselineRanges = new Map()
    for (const k of st.lastSet) {
      const [place, , date, time] = k.split('_')
      const r = hourRange(time)
      if (!r) continue
      const key = `${place}|${date}`
      if (!baselineRanges.has(key)) baselineRanges.set(key, [])
      baselineRanges.get(key).push(r)
    }
    const pushAdded = added.filter(d => !coveredBy(d.place, d.date, hourRange(d.time), baselineRanges.get(`${d.place}|${d.date}`) || []))
    if (pushAdded.length !== added.length) {
      console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 新增推送静默 ${added.length - pushAdded.length} 个（重切块，基线已覆盖）`)
    }

    core.recordStats('added', added)
    core.recordStats('removed', realRemoved)

    // 扫描联动同步（PR #56）：江户川有空位消失 → 联动触发一次官网同步
    maybeTriggerLinkedSync(name, realRemoved.length)

    if (added.length === 0 && removed.length === 0) {
      if (forcePush && !silent) {
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] FORCE_PUSH 强制推送 ${filtered.length}`)
        if (filtered.length > 0) {
          await sendTelegram(filtered, currentVersion, undefined, { weekendOnly })
        } else {
          await sendNoSlotsMessageFor(name)
        }
      } else {
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] ${filtered.length} 空位 无变化${silent ? '（静默重扫）' : ''} · ${formatDuration(Date.now() - scanStart)}`)
      }
      return
    }

    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] ${filtered.length} 空位 DIFF +${added.length} -${removed.length}${silent ? '（静默重扫）' : ''} · ${formatDuration(Date.now() - scanStart)}`)

    st.lastSet = nextUids
    saveLastSets()

    // 静默重扫（PR #55）：走到这里基线/当前空位/候选池/指定名单同步都已按
    // 常规扫描更新完毕，以下推送面全部跳过——新增不推、不登记持续推送、
    // 不触发 auto-book、消失不发减少通知（基线已吸收 diff，场次仍可经
    // /run 全量推送与候选池被看到）。
    if (added.length > 0 && !silent) {
      // 先登记持续推送覆盖的新增空位（周末/祝日 + 平日 19 点），首推消息里的铃铛即显示为开启
      for (const d of added) {
        if (isPersistentPushEligible(d)) armPersistentPush(d, name)
      }
      // 平台时段分流（用户 2026-12-06 晚定）：分流外的场次不发 ✨ 推送，
      // 只记一行静默日志；持续推送登记（上一段）与 auto-book 仍按 added 全量。
      const { pushable: pushableAdded, silenced: filteredAdded } = splitAddedForPush(pushAdded)
      if (filteredAdded.length > 0) {
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 新增推送静默 ${filteredAdded.length} 个（平台时段分流外，不发新增通知）`)
      }
      if (config.getEffective('NOTIFY_ADDED', name) !== false && pushableAdded.length > 0) {
        console.log(`[MONITOR][${name.toUpperCase()}][${trace}] PUSH 发送新增通知 ${pushableAdded.length}`)
        // 新增通知（用户 2026-12-06 定）：标题 ✨ 有新场地，正文只留标题，场次信息
        // 全在按钮文字上（A 案「只留按钮」：避免正文与按钮同行信息重复显示两次；
        // 14:55 曾给正文加场次行供 iOS 横幅预览，用户看过实样后改定 A 案，接受横幅只显示标题）。
        await sendTelegram(pushableAdded, currentVersion, '✨ 有新场地', { weekendOnly })
      }
      await autoBookPlatform(name, added, platformConfig, trace)
    }

    // 空位消失即注销持续推送与「推过」登记（静默模式只注销登记、不发减少通知）
    for (const r of removed) {
      removePersistentPushByUid(r.uid)
      pushedSlotUids.delete(r.uid)
    }
    if (notifyRemovedPushed.length > 0 && !silent && config.getEffective('NOTIFY_REMOVED', name) !== false) {
      await sendRemovedTelegram(notifyRemovedPushed, { weekendOnly })
    }
    // 申込期間外汇总（用户 2026-12-06 补定）：逐条静默之外每轮补发一条汇总，
    // 提醒旧推送按钮已失效。不套 weekendOnly / NOTIFY_REMOVED（它不是逐条
    // 减少通知）；静默重扫仍不发（#55 推送面全跳过）。
    if (periodClosedRemoved.length > 0 && !silent) {
      await sendPeriodClosedSummary(periodClosedRemoved)
    }
  } catch (e) {
    console.log(`[MONITOR][${name.toUpperCase()}][${trace}] 扫描失败:`, e.message)
  } finally {
    st.scanning = false
    // 期间有订后静默重扫排队 → 接着执行（PR #55）
    await drainSilentRescan(name)
  }
}

// ========================
// HTTP API
// ========================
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

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname

    // GET /api/status
    if (req.method === 'GET' && pathname === '/api/status') {
      const platforms = {}
      for (const name of config.getPlatformNames()) {
        const st = runtime[name]
        platforms[name] = {
          interval: getPlatformInterval(name),
          nextRunAt: st.nextRunAt,
          scanning: st.scanning,
          paused: st.paused
        }
      }
      return json(res, {
        running: isRunning(),
        scanning: false,
        autoBooking: isAutoBooking(),
        slotCount: currentData.length,
        version: currentVersion,
        interval: getEffectiveInterval(),
        jitterMax: getEffectiveJitter(),
        platforms,
        config: {
          global: config.global,
          platforms: config.getAllPlatforms()
        }
      })
    }

    // POST /api/run   body: { platforms?: string[], statusMessage?: { chatId, messageId }, silent?: boolean }
    // /run 即时推送（2026-12-06 晚改定）：走 requestManualScan → runManualPush，
    // 不再重扫，直接推 currentSlotMap 现势，秒级返回；忙碌不排队（无 deferred）。
    // statusMessage（PR #53）：telegram-bot /run 的状态消息，本次 run 全平台完成时
    // 由 monitor 收尾（删/改文案）；不带该字段时各平台自行发暂无提示（面板 quickRun）
    if (req.method === 'POST' && pathname === '/api/run') {
      const body = await parseBody(req).catch(() => null)
      const platforms = Array.isArray(body?.platforms) ? body.platforms : null
      const names = platforms && platforms.length > 0 ? platforms : activePlatformNames()
      const sm = body?.statusMessage
      const hasStatusMessage = !!(sm && Number.isFinite(sm.chatId) && Number.isFinite(sm.messageId) && names.length > 0)
      // 订后静默重扫（PR #55）：silent=true 且不带 statusMessage → 走静默路
      // （只更新数据、零推送、短时合并），不进 /run 即时推送
      if (body?.silent === true && !hasStatusMessage) {
        ;(async () => {
          for (const p of names) await requestSilentRescan(p)
        })().catch(e => console.error('[/api/run] 静默重扫 error:', e))
        return json(res, { success: true, message: '静默重扫已触发' })
      }
      const statusGroup = hasStatusMessage
        ? manualRunStatus.create(sm.chatId, sm.messageId, names[0], names)
        : null
      ;(async () => {
        for (const p of names) await requestManualScan(p, statusGroup ? { statusGroup } : {})
      })().catch(e => console.error('[/api/run] error:', e))
      return json(res, { success: true, message: '已即时推送当前空位' })
    }

    // POST /api/pause —— 暂停所有平台 scheduler，清理所有 timer
    if (req.method === 'POST' && pathname === '/api/pause') {
      for (const st of Object.values(runtime)) {
        st.paused = true
        if (st.timer) {
          clearTimeout(st.timer)
          st.timer = null
        }
      }
      return json(res, { success: true, message: '已暂停' })
    }

    // POST /api/resume —— 恢复所有平台 scheduler（不创建重复 timer）
    if (req.method === 'POST' && pathname === '/api/resume') {
      for (const name of activePlatformNames()) {
        const st = runtime[name]
        st.paused = false
        if (!st.timer) schedulePlatform(name)
      }
      return json(res, { success: true, message: '已恢复' })
    }

    // GET /api/places
    if (req.method === 'GET' && pathname === '/api/places') {
      const places = []
      for (const pname of config.getPlatformNames()) {
        const pc = config.getPlatform(pname)
        if (pc.enabled === false) continue
        for (const [name, v] of Object.entries(pc.PLACE_MAP || {})) {
          places.push({
            platform: pname,
            name,
            short: v.short,
            emoji: v.emoji,
            bike: v.bike || '',
            enabled: pc.TARGET_PLACE?.includes(name) || false
          })
        }
      }
      return json(res, { places })
    }

    // POST /api/places/toggle
    if (req.method === 'POST' && pathname === '/api/places/toggle') {
      const { platform, place } = await parseBody(req)
      if (!platform || !place) {
        return json(res, { success: false, message: '缺少 platform 或 place' }, 400)
      }
      const pc = config.getPlatform(platform)
      if (!pc.PLACE_MAP?.[place]) {
        return json(res, { success: false, message: '场地不存在' }, 404)
      }
      const enabled = pc.TARGET_PLACE?.includes(place)
      if (enabled) {
        pc.TARGET_PLACE = (pc.TARGET_PLACE || []).filter(p => p !== place)
      } else {
        pc.TARGET_PLACE = pc.TARGET_PLACE || []
        pc.TARGET_PLACE.push(place)
      }
      config.setPlatform(platform, 'TARGET_PLACE', pc.TARGET_PLACE)
      config.save()
      return json(res, { success: true, enabled: !enabled })
    }

    // POST /api/push/toggle-batch body: { id }（翻转一批空位的持续推送开关，一键按钮用；只影响这一批）
    if (req.method === 'POST' && pathname === '/api/push/toggle-batch') {
      const body = await parseBody(req).catch(() => null)
      if (!body?.id) return json(res, { success: false, message: '缺少 id' }, 400)
      const result = toggleBatchPush(body.id)
      if (!result) return json(res, { success: false, message: '这批推送已过期' }, 404)
      return json(res, result)
    }

    // POST /api/config/set
    if (req.method === 'POST' && pathname === '/api/config/set') {
      const { key, value, platform } = await parseBody(req)
      if (!key) return json(res, { success: false, message: '缺少 key' }, 400)
      if (platform) {
        config.setPlatform(platform, key, value)
      } else {
        if (!(key in config.global)) {
          return json(res, { success: false, message: `不存在配置项 ${key}` }, 400)
        }
        config.set(key, value)
      }
      config.save()
      // booking-service 只在启动时拉一次配置：通知它热重拉（尽力而为，失败只记日志，不影响本次 set）
      notifyBookingConfigReload(BOOKING_HOST).then(r => {
        if (r.success) console.log('[config] booking-service 已重拉配置')
        else console.warn(`[config] 通知 booking-service 重拉配置失败: ${r.message}`)
      })
      return json(res, { success: true })
    }

    // POST /api/places/add
    if (req.method === 'POST' && pathname === '/api/places/add') {
      const { platform, name, short, emoji, bike } = await parseBody(req)
      if (!platform || !name) {
        return json(res, { success: false, message: '缺少 platform 或 name' }, 400)
      }
      const pc = config.getPlatform(platform)
      if (!pc.TARGET_PLACE?.includes(name)) {
        pc.TARGET_PLACE = pc.TARGET_PLACE || []
        pc.TARGET_PLACE.push(name)
      }
      pc.PLACE_MAP = pc.PLACE_MAP || {}
      pc.PLACE_MAP[name] = { short: short || name, emoji: emoji || '🎾', bike: bike || '' }
      config.setPlatform(platform, 'TARGET_PLACE', pc.TARGET_PLACE)
      config.setPlatform(platform, 'PLACE_MAP', pc.PLACE_MAP)
      config.save()
      return json(res, { success: true })
    }

    // POST /api/places/remove
    if (req.method === 'POST' && pathname === '/api/places/remove') {
      const { platform, name } = await parseBody(req)
      if (!platform || !name) {
        return json(res, { success: false, message: '缺少 platform 或 name' }, 400)
      }
      const pc = config.getPlatform(platform)
      if (!pc.PLACE_MAP?.[name]) {
        return json(res, { success: false, message: '场地不存在' }, 404)
      }
      pc.TARGET_PLACE = (pc.TARGET_PLACE || []).filter(p => p !== name)
      delete pc.PLACE_MAP[name]
      config.setPlatform(platform, 'TARGET_PLACE', pc.TARGET_PLACE)
      config.setPlatform(platform, 'PLACE_MAP', pc.PLACE_MAP)
      config.save()
      return json(res, { success: true })
    }

    // POST /api/persistent/toggle body: { id }（id 为完整 ucode 或 slotToken，开关持续推送：周末/祝日 + 平日 19 点）
    if (req.method === 'POST' && pathname === '/api/persistent/toggle') {
      const body = await parseBody(req).catch(() => null)
      const id = body?.id || body?.ucode || body?.token
      if (!id) return json(res, { success: false, message: '缺少 id' }, 400)
      const result = togglePersistentPush(String(id))
      if (!result) return json(res, { success: false, message: '空位已过期' }, 404)
      if (result.weekendHoliday === false) return json(res, { success: false, message: '仅周末/祝日及平日 19 点空位支持持续推送' }, 400)
      return json(res, { success: true, enabled: result.enabled, slot: result.slot })
    }

    // GET /api/persistent — 当前持续推送登记（排查用）
    if (req.method === 'GET' && pathname === '/api/persistent') {
      return json(res, {
        success: true,
        items: [...persistentPush.values()].map(e => ({
          uid: e.slot.uid, platform: e.platform, enabled: e.enabled,
          pushCount: e.pushCount, nextPushAt: e.nextPushAt
        }))
      })
    }

    // GET /api/delayed-auto-book — 当前延迟自动预约观望登记（排查用）
    if (req.method === 'GET' && pathname === '/api/delayed-auto-book') {
      return json(res, {
        success: true,
        items: [...delayedAutoBook.values()].map(e => ({
          uid: e.slot.uid, platform: e.platform,
          firstSeenAt: e.firstSeenAt, grabAt: e.grabAt
        }))
      })
    }

    // GET /api/bear-day?date=YYYY-MM-DD — 某天 Tennis Bear 行程时间块
    // （取消预约确认卡用它提示「这场有活动」；抓取失败如实返回 success:false，
    // 调用方拿不到就跳过提示，不阻断取消流程）
    if (req.method === 'GET' && pathname === '/api/bear-day') {
      const date = url.searchParams.get('date') || ''
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json(res, { success: false, message: 'date 参数不合法' }, 400)
      }
      try {
        const blocks = await fetchBearDayBlocks(date)
        return json(res, { success: true, date, blocks })
      } catch (e) {
        return json(res, { success: false, message: e.message }, 500)
      }
    }

    // GET /api/stats
    if (req.method === 'GET' && pathname === '/api/stats') {
      const allPlaceMaps = {}
      for (const pname of config.getPlatformNames()) {
        const pc = config.getPlatform(pname)
        Object.assign(allPlaceMaps, pc.PLACE_MAP || {})
      }
      const report = core.buildStatsReport(allPlaceMaps)
      return json(res, { report, parts: core.splitForTelegram(report, 3800) })
    }

    // GET /api/log?n=50
    if (req.method === 'GET' && pathname === '/api/log') {
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n')) || 50))
      return json(res, { lines: logBuffer.slice(-n) })
    }

    // GET /api/place/:platform/:place[?min=3] — 某场地当前空位（兼容旧推送按钮，周末/祝日在前）
    //   min 省略 → 用配置阈值合并的结果；min=3 → 用原始格按 3h 临时重合并（不改配置）
    if (req.method === 'GET' && pathname.startsWith('/api/place/')) {
      const parts = decodeURIComponent(pathname.replace('/api/place/', '')).split('/')
      const platform = parts[0]
      const place = parts.slice(1).join('/')
      const minHours = Number(url.searchParams.get('min')) || 0
      if (minHours > 0) {
        return json(res, {
          success: true,
          min: minHours,
          slots: rematchPlaceSlots(platform, place, minHours, runtime[platform]?.rawCells)
        })
      }
      const slots = sortWeekendOrHolidayFirst((currentData || []).filter(s =>
        s.platform === platform && s.place === place
      ))
      return json(res, { success: true, slots })
    }

    // GET /api/push-snapshot/:token[?min=3] — 推送"查看空位"按钮对应的快照（只含本次推送的 slot，周末/祝日在前）
    //   min 省略 → 本次推送的合并结果；min=3 → 用该快照留存的原始格按 3h 临时重合并
    if (req.method === 'GET' && pathname.startsWith('/api/push-snapshot/')) {
      const token = decodeURIComponent(pathname.replace('/api/push-snapshot/', ''))
      const snap = pushSnapshots.get(token)
      if (!snap) return json(res, { success: false, message: '该推送已过期，请等待下次推送' }, 404)
      const minHours = Number(url.searchParams.get('min')) || 0
      if (minHours > 0) {
        const raw = snap.rawCells?.length ? snap.rawCells : runtime[snap.platform]?.rawCells
        return json(res, {
          success: true,
          platform: snap.platform,
          place: snap.place,
          min: minHours,
          slots: rematchPlaceSlots(snap.platform, snap.place, minHours, raw)
        })
      }
      return json(res, { success: true, platform: snap.platform, place: snap.place, slots: sortWeekendOrHolidayFirst(snap.slots) })
    }

    // POST /api/slot/register body: { slots }（登记余段等临时 slot 进 ephemeralSlots，供 /api/slot 反查；telegram-bot 推余段按钮前调用）
    if (req.method === 'POST' && pathname === '/api/slot/register') {
      const body = await parseBody(req).catch(() => null)
      const registered = registerRemainderSlots(body?.slots)
      if (registered === 0) return json(res, { success: false, message: '无可登记的 slot（缺 ucode）' }, 400)
      return json(res, { success: true, registered })
    }

    // ===== 放号指定抢单（PR #34）=====
    // GET /api/release/targets — 当前放号月的指定名单 + 候选池状态 + 当月存档条数
    if (req.method === 'GET' && pathname === '/api/release/targets') {
      const month = getReleaseMonthPrefix()
      const pool = releaseTargetStore.getPool(month)
      return json(res, {
        success: true,
        month,
        targets: releaseTargetStore.list(month),
        successCap: releaseTargetStore.getSuccessCap(month),
        archivedCount: releaseTargetStore.getArchive(month).length,
        grabProgress: releaseTargetStore.grabProgress(month),
        pool: pool ? {
          generatedAt: pool.generatedAt,
          count: (pool.slots || []).length,
          // 可指定数 = 池子展示口径（周末/祝日全天 + 平日 19:00 起），名单视图显示用
          displayCount: (pool.slots || []).filter(d => isWeekendOrHoliday(d) || String(d.start || d.time || '') >= '19:00').length,
          weekendCount: (pool.slots || []).filter(d => isWeekendOrHoliday(d)).length,
          weekendAsOf: pool.slices?.weekend?.refreshedAt || null,
          weekdayAsOf: pool.slices?.weekday?.refreshedAt || null
        } : null
      })
    }

    // GET /api/release/targets/archive[?month=YYYY-MM] — 移出存档（按放号月分组）
    if (req.method === 'GET' && pathname === '/api/release/targets/archive') {
      const month = url.searchParams.get('month') || undefined
      return json(res, { success: true, archive: releaseTargetStore.getArchive(month) })
    }

    // POST /api/release/targets body: { slot } — 添加一条指定（主会话替用户录入用）
    if (req.method === 'POST' && pathname === '/api/release/targets') {
      const body = await parseBody(req).catch(() => null)
      const slot = body?.slot
      if (!slot || !slot.ucode || !slot.date) {
        return json(res, { success: false, message: '缺少 slot（需含 ucode/date）' }, 400)
      }
      const month = getReleaseMonthPrefix()
      if (!String(slot.date).startsWith(month)) {
        return json(res, { success: false, message: `该场次不属于当前放号月 ${month}` }, 400)
      }
      const result = releaseTargetStore.add(month, slot)
      console.log(`[放号指定] 接口添加指定：${slot.date} ${slot.time || ''} ${slot.place || ''}${slot.court || ''}（added=${result.added}，共 ${result.count} 个）`)
      return json(res, { success: true, added: result.added, count: result.count, targets: result.targets })
    }

    // POST /api/release/targets/cap body: { count } — 成功上限（替补逻辑）：
    // 存 data 文件 successCap（不碰服务器 yaml）；count<=0/null 清除=不限制。
    if (req.method === 'POST' && pathname === '/api/release/targets/cap') {
      const body = await parseBody(req).catch(() => null)
      const month = getReleaseMonthPrefix()
      const cap = releaseTargetStore.setSuccessCap(month, body?.count)
      console.log(`[放号指定] 成功上限设置：${cap == null ? '不限制' : cap}（${month}）`)
      return json(res, { success: true, month, successCap: cap })
    }

    // POST /api/release/targets/toggle body: { id }（id 为完整 ucode 或 slotToken；Telegram 🎯 按钮经 telegram-bot 转发）
    if (req.method === 'POST' && pathname === '/api/release/targets/toggle') {
      const body = await parseBody(req).catch(() => null)
      const id = body?.id || body?.ucode || body?.token
      if (!id) return json(res, { success: false, message: '缺少 id' }, 400)
      const month = getReleaseMonthPrefix()
      const found = releaseTargetStore.findSlot(month, String(id))
      if (!found) return json(res, { success: false, message: '池子已过期或目标不存在' }, 404)
      const result = releaseTargetStore.toggle(month, found.slot)
      if (!result) return json(res, { success: false, message: '切换失败' }, 400)
      console.log(`[放号指定] 切换指定：${found.slot.date} ${found.slot.time || ''} ${found.slot.place || ''}${found.slot.court || ''} → ${result.designated ? '已指定' : '已取消'}（共 ${result.count} 个）`)
      return json(res, { success: true, designated: result.designated, count: result.count, slot: result.slot })
    }

    // POST /api/release/targets/remove body: { id }（id 为完整 ucode 或 slotToken；
    // Telegram「📋 指定名单」单条移除按钮经 telegram-bot 转发，PR #50）。
    // 与池子 🎯 切换同一移除语义（移入存档，原因：手动移除），但不是切换：
    // 条目不在名单里 → 404，绝不反向添加。
    if (req.method === 'POST' && pathname === '/api/release/targets/remove') {
      const body = await parseBody(req).catch(() => null)
      const id = body?.id || body?.ucode || body?.token
      if (!id) return json(res, { success: false, message: '缺少 id' }, 400)
      const month = getReleaseMonthPrefix()
      const found = releaseTargetStore.findSlot(month, String(id))
      if (!found || !found.designated) return json(res, { success: false, message: '指定名单中没有该条目' }, 404)
      const removed = releaseTargetStore.remove(month, found.slot.ucode)
      if (!removed) return json(res, { success: false, message: '指定名单中没有该条目' }, 404)
      console.log(`[放号指定] 名单视图移除指定：${removed.date} ${removed.time || ''} ${removed.place || ''}${removed.court || ''}（已入档）`)
      return json(res, { success: true, removed, count: releaseTargetStore.list(month).length })
    }

    // POST /api/release/targets/clear — 清空指定名单（全部移入存档，原因：手动清空）
    if (req.method === 'POST' && pathname === '/api/release/targets/clear') {
      const month = getReleaseMonthPrefix()
      const cleared = releaseTargetStore.clear(month)
      console.log(`[放号指定] 接口清空指定名单：${cleared} 条已移入存档`)
      return json(res, { success: true, cleared })
    }

    // DELETE /api/release/targets/:ucode — 移除一条指定（移入存档，原因：手动移除）
    if (req.method === 'DELETE' && pathname.startsWith('/api/release/targets/')) {
      const ucode = decodeURIComponent(pathname.replace('/api/release/targets/', ''))
      const month = getReleaseMonthPrefix()
      const removed = releaseTargetStore.remove(month, ucode)
      if (!removed) return json(res, { success: false, message: '指定名单中没有该条目' }, 404)
      console.log(`[放号指定] 接口移除指定：${removed.date} ${removed.time || ''} ${removed.place || ''}${removed.court || ''}（已入档）`)
      return json(res, { success: true, removed, count: releaseTargetStore.list(month).length })
    }

    // POST /api/release/pool body: { platform?, push? } — 手动生成候选池（异步，完成后推送 Telegram；push=false 只落盘）
    if (req.method === 'POST' && pathname === '/api/release/pool') {
      const body = await parseBody(req).catch(() => null)
      let name = body?.platform || null
      if (!name) {
        name = activePlatformNames().find(n => normalizeReleaseReminder(getReleaseReminderConfig(n))) || null
      }
      if (!name || !runtime[name]) return json(res, { success: false, message: '没有配置放号提醒的平台' }, 400)
      const push = body?.push !== false
      generateReleasePool(name, { push })
        .then(r => { if (!r.success) console.log(`[放号指定] ${name} 手动生成候选池未成功: ${r.message}`) })
        .catch(e => console.log(`[放号指定] ${name} 手动生成候选池失败:`, e.message))
      return json(res, { success: true, message: '候选池生成已触发，完成后推送' })
    }

    // POST /api/release/pool/view body: { platform? } — 即时查看已存候选池（PR #40）：
    // 不触发扫描，monitor 直接把存池推送到 Telegram；Telegram「🎯 次月抢场」/ /pool 走这里。
    if (req.method === 'POST' && pathname === '/api/release/pool/view') {
      const body = await parseBody(req).catch(() => null)
      let name = body?.platform || null
      if (!name) {
        name = activePlatformNames().find(n => normalizeReleaseReminder(getReleaseReminderConfig(n))) || null
      }
      if (!name || !runtime[name]) return json(res, { success: false, message: '没有配置放号提醒的平台' }, 400)
      const r = await pushStoredReleasePool(name)
      return json(res, r)
    }

    // GET /api/slot/:id（id 为完整 ucode 或 slotToken，按钮只传 token 以规避 callback_data 64 字节限制）
    if (req.method === 'GET' && pathname.startsWith('/api/slot/')) {
      const id = decodeURIComponent(pathname.replace('/api/slot/', ''))
      let slot = currentSlotMap.get(id) || ephemeralSlots.get(id)?.slot
      if (!slot) {
        for (const s of currentSlotMap.values()) {
          if (slotToken(s.ucode) === id) { slot = s; break }
        }
      }
      if (!slot) {
        for (const e of ephemeralSlots.values()) {
          if (slotToken(e.slot.ucode) === id) { slot = e.slot; break }
        }
      }
      if (!slot) {
        return json(res, { success: false, message: 'slot 已过期' }, 404)
      }
      return json(res, { success: true, slot })
    }

    // GET /api/schedule-status
    if (req.method === 'GET' && pathname === '/api/schedule-status') {
      const platforms = {}
      for (const name of config.getPlatformNames()) {
        const st = runtime[name]
        platforms[name] = {
          interval: getPlatformInterval(name),
          nextRunAt: st.nextRunAt,
          scanning: st.scanning,
          paused: st.paused,
          firstRun: st.firstRun
        }
      }
      return json(res, {
        running: isRunning(),
        interval: getEffectiveInterval(),
        autoBooking: isAutoBooking(),
        lastScanVersion: currentVersion,
        platforms
      })
    }

    json(res, { success: false, message: 'Not found' }, 404)
  } catch (e) {
    json(res, { success: false, message: e.message }, 400)
  }
})

// ========================
// 启动
// ========================
async function start() {
  await loadState()
  cleanOldLogs(30)

  // HTTP API 服务
  server.listen(PORT, () => {
    console.log(`[monitor-service] HTTP API 启动于 http://localhost:${PORT}`)
  })

  // 各平台各自首次扫描（PUSH_ON_INIT 平台内独立处理）
  const names = activePlatformNames()
  console.log(`[monitor-service] 激活平台: ${names.map(n => `${n}(${getPlatformInterval(n)}s)`).join(', ') || '（无）'}`)
  for (const name of names) {
    await scanPlatform(name)
  }

  // 持续推送登记恢复对账：落盘恢复的登记与首轮扫描结果核对，失效的静默注销
  reconcileRestoredPersistentPush()

  // 各平台独立定时器
  for (const name of names) {
    schedulePlatform(name)
  }

  // 放号提醒：每 30s 轮询一次（只有配置了 RELEASE_REMINDER 的平台会命中）。
  // 配置可能之后通过 /set 增删，所以轮询常驻，不在启动时按当时配置裁剪。
  const reminderNames = names.filter(n => getReleaseReminderConfig(n))
  console.log(`[monitor-service] 放号提醒: ${reminderNames.length > 0
    ? reminderNames.map(n => `${n} ${JSON.stringify(getReleaseReminderConfig(n))}`).join(' · ')
    : '未配置（可在平台配置里加 RELEASE_REMINDER）'}`)
  checkReleaseReminders()
  setInterval(checkReleaseReminders, 30 * 1000)

  // 放号日定向扫描 + 自动抢：每 30s 轮询一次（只有配置了 RELEASE_REMINDER 的平台会命中）
  checkReleaseFlow()
  setInterval(checkReleaseFlow, 30 * 1000)

  // 订后静默重扫兜底排空（PR #55）：排队中的静默重扫主要靠扫描收尾点排空，
  // 这里每 15s 顺手看一眼，防它卡在没有扫描收尾事件的任务后面
  setInterval(() => {
    for (const n of activePlatformNames()) {
      drainSilentRescan(n).catch(e => console.error('[静默重扫] 排空失败:', e.message))
    }
  }, 15 * 1000)

  // 周末/祝日持续推送：每 60s 检查一次到期的登记并重推
  setInterval(() => { checkPersistentPush().catch(e => console.error('[持续推送] 检查失败:', e.message)) }, 60 * 1000)

  // 延迟自动预约（发现空位先观望，还在才抢）：每 60s 检查一次观望到期的登记
  setInterval(() => { checkDelayedAutoBook().catch(e => console.error('[延迟自动抢] 检查失败:', e.message)) }, 60 * 1000)

  // 清理旧日志
  setInterval(() => cleanOldLogs(30), 24 * 60 * 60 * 1000)
}

start().catch(e => console.error('启动失败:', e))
