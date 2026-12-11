/**
 * Telegram Bot
 *
 * 独立的 Telegram 交互服务
 * - 处理所有用户命令和按钮回调
 * - 通过 HTTP API 与 Monitor Service 和 Booking Service 通信
 * - 管理预约提醒
 *
 * 不执行扫描、不执行预约、不管理预约数据
 */
// 日志时间戳前缀（PR #30，PR #31 瘦身为 [MM.DD HH:mm:ss]）：必须最先装——pm2 文件日志每行带
require('@tennis-bot/utils/log-timestamp').installLogTimestamps()
require('@tennis-bot/config/loadEnv')()
const http = require('http')
const { spawn } = require('child_process')
const path = require('path')
const TelegramBot = require('node-telegram-bot-api')
const { formatSlotText, formatReminderButtonLabel, displayCourt, escapeMarkdown } = require('@tennis-bot/notifier')
const { parseSlotStartDateTimeSafe, parseSlotDayKey, formatTimeDisplay, formatDateDisplayFromIso, toMinutes, slotToken } = require('@tennis-bot/utils')
const readline = require('readline')
const { createPollingErrorLogger } = require('./polling-errors')
const { mergeBookedForDisplay, findDisplayByToken, displayMembers } = require('./booked-merge')

// 时段总小时数：优先 duration（分钟），缺省时按起止时间推算
function slotHours(d) {
  let minutes = Number(d.duration)
  if (!minutes || minutes <= 0) {
    const s = toMinutes(d.start)
    const e = toMinutes(d.end)
    if (e > s) minutes = e - s
  }
  return minutes > 0 ? minutes / 60 : 0
}

function hoursLabel(hours) {
  const h = Number(hours)
  if (!h || h <= 0) return ''
  return `${Number.isInteger(h) ? h : +h.toFixed(1)}h`
}

// 余段预约按钮（日常预订覆盖校验失败后，booking 随失败结果带回的剩余可订
// 时段）：与 monitor 推送的普通预约按钮完全同构（book_<slotToken(ucode)>），
// 点击走既有 book_ 回调 → GET /api/slot 反查（余段须先经 /api/slot/register
// 登记进 monitor 的 ephemeralSlots）→ doBook。只推不自动订。
function buildRemainderButtons(slots, pc) {
  return (slots || []).filter(d => d && d.ucode).map(d => [{
    text: formatSlotText(d, pc),
    callback_data: `book_${slotToken(d.ucode)}`
  }])
}

// 执行预约（book_ 与 confirm_book_ 共用）：取最新 slot → POST /api/book → 结果通知 → 触发重扫
// 传入 progressMsgId 时，把这条"预约中"消息编辑成结果（没有则直接发新消息）
async function doBook(bot, chatId, ucode, progressMsgId) {
  const sendResult = async (text, extra) => {
    if (progressMsgId) {
      try {
        await bot.editMessageText(text, { ...extra, chat_id: chatId, message_id: progressMsgId })
        return
      } catch (e) {
        console.warn('[doBook] 编辑结果消息失败，改为新发:', e.message)
      }
    }
    await bot.sendMessage(chatId, text, extra)
  }
  try {
    const slotRes = await monitorApi('GET', `/api/slot/${encodeURIComponent(ucode)}`)
    if (!slotRes.data?.success || !slotRes.data?.slot) {
      await sendResult('⚠️ 数据已过期，请重新获取')
      return
    }
    const raw = slotRes.data.slot
    const pc = await getPlatformConfig(raw.platform)
    const bookRes = await bookingApi('POST', '/api/book', { platform: raw.platform, slot: raw })
    if (bookRes.data?.success) {
      const shown = bookRes.data?.fee?.total != null ? { ...raw, totalFee: bookRes.data.fee.total } : raw
      await sendResult(
        `🎉 *预约成功！*\n━━━━━━━━━━━━━━\n${formatSlotText(shown, pc, { showBike: true, showFee: true, style: 'detail' })}`,
        { parse_mode: 'Markdown' }
      )
      // 订后静默重扫（PR #55）：只刷预约所在平台的数据、不再全量推送
      await monitorApi('POST', '/api/run', { platforms: [raw.platform], silent: true })
    } else {
      await sendResult(
        `❌ *预约失败*\n━━━━━━━━━━━━━━\n${formatSlotText(raw, pc, { style: 'detail' })}\n\n🧨 ${escapeMarkdown(bookRes.data?.message || '未知错误')}`,
        { parse_mode: 'Markdown' }
      )
      // 覆盖校验失败带回的余段：先登记到 monitor（按钮点击时 /api/slot 才
      // 反查得到），再单独发一条带预约按钮的消息让用户点选（只推不自动订）
      const remainders = Array.isArray(bookRes.data?.remainders)
        ? bookRes.data.remainders.filter(d => d && d.ucode)
        : []
      if (remainders.length > 0) {
        try {
          await monitorApi('POST', '/api/slot/register', { slots: remainders })
          await bot.sendMessage(chatId,
            '↩️ *还有剩余时段可订*\n━━━━━━━━━━━━━━\n原时段有一部分已被订走、未提交。下面是剩下的可订时段，点按钮即可预约：',
            { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buildRemainderButtons(remainders, pc) } })
        } catch (e) {
          console.warn('[doBook] 余段推送失败:', e.message)
        }
      }
    }
  } catch (e) {
    await sendResult(
      `❌ *预约失败*\n━━━━━━━━━━━━━━\n${escapeMarkdown(e.message)}`,
      { parse_mode: 'Markdown' }
    )
  }
}

const MONITOR_HOST = process.env.MONITOR_HOST || 'http://localhost:3000'
const BOOKING_HOST = process.env.BOOKING_HOST || 'http://localhost:4000'
const TB_HOST = process.env.TB_API_URL || 'http://localhost:6510'

// 收集所有 Bot Token：BOT_TOKEN + 所有 <PLATFORM>_BOT_TOKEN，去重
function collectBotTokens() {
  const tokens = []
  const add = t => { if (t && !tokens.includes(t)) tokens.push(t) }
  add(process.env.BOT_TOKEN)
  for (const key of Object.keys(process.env)) {
    if (key.endsWith('_BOT_TOKEN') && process.env[key]) add(process.env[key])
  }
  return tokens
}

function resolveChatId() {
  if (process.env.CHAT_ID) return process.env.CHAT_ID
  for (const key of Object.keys(process.env)) {
    if (key.endsWith('_CHAT_ID') && process.env[key]) {
      console.log(`[telegram-bot] 使用 ${key} 作为 ADMIN_ID`)
      return process.env[key]
    }
  }
  return null
}

const ADMIN_ID = Number(resolveChatId())
if (!ADMIN_ID) {
  console.error('[telegram-bot] 未找到 CHAT_ID，请在 .env 中配置 CHAT_ID 或 <PLATFORM>_CHAT_ID')
  process.exit(1)
}

// 每个 token 一个 TelegramBot 实例，全部 polling（这样每个 bot 里的命令都能用）
const botTokens = collectBotTokens()
if (botTokens.length === 0) {
  console.error('[telegram-bot] 未找到任何 Bot Token，请在 .env 中配置 BOT_TOKEN 或 <PLATFORM>_BOT_TOKEN')
  process.exit(1)
}

const botByToken = new Map()
// polling_error 必须注册监听：node-telegram-bot-api 在无监听时自己
// console.error 输出（无时间戳、不可回溯，曾刷出 33k 行错误日志）；
// 注册后由共用的汇总 logger 接管（同类错误窗口内只打一行，见 polling-errors.js）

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

const pollingErrorLogger = createPollingErrorLogger()
for (const token of botTokens) {
  const b = wrapSendRetry(new TelegramBot(token, { polling: true }))
  b._token = token
  b.on('polling_error', pollingErrorLogger)
  botByToken.set(token, b)
}
const bots = [...botByToken.values()]

// 平台推送/提醒用哪个 bot：优先 <PLATFORM>_BOT_TOKEN，否则回退到第一个 bot
function getBotForPlatform(platformName) {
  const key = `${String(platformName || '').toUpperCase()}_BOT_TOKEN`
  const token = process.env[key]
  if (token && botByToken.has(token)) return botByToken.get(token)
  return bots[0]
}

// 当前 bot 负责哪些平台：手动 /run 时只扫这些平台，各平台通知仍推送到各自 bot
async function getPlatformsForBot(bot) {
  try {
    const res = await monitorApi('GET', '/api/status')
    const names = Object.keys(res.data?.config?.platforms || {})
    return names.filter(p => getBotForPlatform(p) === bot)
  } catch {
    return []
  }
}

// 场地开关等列表按 bot 归属过滤：每个 bot 只显示自己绑定的平台场地。
// 通过 <PLATFORM>_BOT_TOKEN（或 BOT_TOKEN 兜底）判断场地归属哪个 bot；
// 一个 bot 绑定到唯一平台时过滤，绑定多个/无归属时显示全部（保持原行为）。
function filterPlacesByBot(places, bot) {
  const token = bot._token
  const own = (places || []).filter(p =>
    (process.env[`${String(p.platform || '').toUpperCase()}_BOT_TOKEN`] || process.env.BOT_TOKEN) === token
  )
  const platforms = [...new Set(own.map(p => p.platform))]
  if (platforms.length !== 1) return places || []
  return (places || []).filter(p => p.platform === platforms[0])
}

// ========================
// HTTP Helpers
// ========================
function httpRequest(host, method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, host)
    const opts = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: { 'Content-Type': 'application/json' }
    }
    const req = http.request(opts, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }) }
        catch { resolve({ status: res.statusCode, data }) }
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

function monitorApi(method, path, body) {
  return httpRequest(MONITOR_HOST, method, path, body)
}

function bookingApi(method, path, body) {
  return httpRequest(BOOKING_HOST, method, path, body)
}

function tbApi(method, path, body) {
  return httpRequest(TB_HOST, method, path, body)
}

// 平台配置缓存
let _platformsCache = null
async function getPlatformConfig(platformName) {
  if (!_platformsCache) {
    try {
      const res = await monitorApi('GET', '/api/status')
      _platformsCache = res.data?.config?.platforms || {}
    } catch {
      return {}
    }
  }
  return _platformsCache[platformName] || {}
}

// 从 /api/status 获取全局配置
async function getGlobalConfig() {
  try {
    const res = await monitorApi('GET', '/api/status')
    return res.data?.config?.global || {}
  } catch {
    return {}
  }
}

// 第一个启用的平台（默认活动平台）
async function getActivePlatform() {
  const res = await monitorApi('GET', '/api/status')
  const platforms = res.data?.config?.platforms || {}
  const enabled = Object.entries(platforms).filter(([, pc]) => pc.enabled !== false)
  return enabled[0]?.[0] || null
}

// 解析可选的 "平台:" 前缀，返回 { platform, rest }
function splitPlatformArg(text) {
  const m = String(text || '').match(/^(\w+):(.*)$/s)
  if (m) return { platform: m[1], rest: m[2] }
  return { platform: null, rest: String(text || '') }
}

// 按 UTF-8 字节数把长文本切成多段（≤ maxBytes），避免超过 Telegram 4096 字符上限报 "message is too long"
function chunkText(text, maxBytes = 3500) {
  const chunks = []
  let cur = ''
  for (const ch of Array.from(String(text || ''))) {
    const next = cur + ch
    if (cur && Buffer.byteLength(next, 'utf8') > maxBytes) {
      chunks.push(cur)
      cur = ch
    } else {
      cur = next
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

// ========================
// Auth
// ========================
function isAdmin(msg) {
  return msg.from.id === ADMIN_ID
}

// ========================
// 状态
// ========================
let remindedSet = new Set()
let reminderIndex = {}
let lastBookedReminderAt = 0

// ========================
// Panel / Formatting
// ========================
const TG_BTN_MAX = 64

function formatToggleButtonLabel(d, platformConfig) {
  const meta = platformConfig.PLACE_MAP?.[d.place] || {}
  const placeShort = (meta.short || d.place || '').trim()
  const court = displayCourt(d)
  const t = formatTimeDisplay(d.time || `${d.start}-${d.end}`)
  const date = d.dateDisplay || d.date
  const bell = d.reminderEnabled === false ? '🔕' : '🔔'
  const fee = d.totalFee ? ` 💰${d.totalFee}` : ''
  const s = `${bell} ${meta.emoji || '🎾'} ${placeShort} ${court} · ${date} ${t}${fee}`
  return Array.from(s).length > TG_BTN_MAX ? Array.from(s).slice(0, TG_BTN_MAX - 1).join('') + '…' : s
}

// ========================
// Reminder helpers
// ========================
async function getBookedReminderIntervalMs(platformName) {
  // 默认 2 小时，从配置读取（global + 平台配置合并，平台优先），不再从 env 取
  const globalCfg = await getGlobalConfig()
  const pc = platformName ? await getPlatformConfig(platformName) : {}
  const hours = Number({ ...globalCfg, ...pc }.BOOKED_REMINDER_INTERVAL_HOURS)
  if (Number.isFinite(hours) && hours > 0) return Math.floor(hours * 60 * 60 * 1000)
  return 2 * 60 * 60 * 1000
}

async function getBookedReminderLeadMs(platformName) {
  // 默认 12 小时，从配置读取（global + 平台配置合并，平台优先），与
  // BOOKED_REMINDER_INTERVAL_HOURS 同一口径：汇总只在最近一场开场前
  // BOOKED_REMINDER_LEAD_HOURS 小时内才开始推（用户 2026-12-10 定）。
  const globalCfg = await getGlobalConfig()
  const pc = platformName ? await getPlatformConfig(platformName) : {}
  const hours = Number({ ...globalCfg, ...pc }.BOOKED_REMINDER_LEAD_HOURS)
  if (Number.isFinite(hours) && hours > 0) return Math.floor(hours * 60 * 60 * 1000)
  return 12 * 60 * 60 * 1000
}

function getFutureBookedSlots(slots) {
  const now = Date.now()
  return slots.filter(s => {
    const start = parseSlotStartDateTimeSafe(s)
    return start && start.getTime() > now
  })
}

function eligibleForBookedSummary(s) {
  // PR #56：汇总计数即时——预约一落盘即计入，不再等订满提醒间隔（旧口径
  // 要求 bookedAt + BOOKED_REMINDER_INTERVAL_HOURS，标题条数长期小于真实
  // 值，2026-12-04 实证实际 6 条只显示 4 条）。防刷屏只靠发送侧间隔门控
  // （pushBookedReminderBySchedule），计数口径与之解耦。
  return s.reminderEnabled !== false
}

function registerReminderMessage(ucode, chatId, messageId, bot) {
  if (!ucode || !chatId || !messageId) return
  if (!reminderIndex[ucode]) reminderIndex[ucode] = []
  reminderIndex[ucode].push({ chatId, messageId, bot })
}

function pruneReminderIndexForUcode(ucode) {
  if (!ucode || !reminderIndex[ucode]) return
  delete reminderIndex[ucode]
}

async function deleteReminderMessagesByUcode(ucode) {
  const list = reminderIndex[ucode] || []
  if (list.length === 0) return 0
  const CONCURRENCY = 6
  let deleted = 0
  for (let i = 0; i < list.length; i += CONCURRENCY) {
    const chunk = list.slice(i, i + CONCURRENCY)
    const results = await Promise.allSettled(
      chunk.map(item => (item.bot || bots[0]).deleteMessage(item.chatId, String(item.messageId)))
    )
    deleted += results.filter(r => r.status === 'fulfilled').length
  }
  delete reminderIndex[ucode]
  return deleted
}

// 返回值：true = 本轮已消费发送间隔（已发送，或没有可发的汇总）；
// false = 被 12h 窗口门挡下未发送，调度侧不更新 lastBookedReminderAt，
// 进窗后的下一个 tick 立即补发。
async function pushBookedReminder(leadMs) {
  const res = await bookingApi('GET', '/api/booked/schedule')
  if (!res.data?.slots) return true
  // PR #57：汇总同样按展示合并计数/成行（合并组任一成员关提醒则整组
  // 不进汇总——展示记录的 reminderEnabled 已是组内 AND，过滤口径不变）。
  const future = mergeBookedForDisplay(res.data.slots).filter(s => eligibleForBookedSummary(s))
  if (future.length === 0) return true

  // 全部平台合并为一条消息推送，不再按平台分开
  future.sort((a, b) => {
    const ta = parseSlotStartDateTimeSafe(a)?.getTime() ?? 0
    const tb = parseSlotStartDateTimeSafe(b)?.getTime() ?? 0
    return ta - tb
  })

  // 12h 窗口门（用户 2026-12-10）：最近一场（排序后第一条）开场还超过
  // BOOKED_REMINDER_LEAD_HOURS 小时，本轮不推；计数/状态维护不受影响。
  const nearestStart = parseSlotStartDateTimeSafe(future[0])
  if (leadMs != null && nearestStart && nearestStart.getTime() - Date.now() > leadMs) return false

  const CHUNK = 10
  const reminderBot = bots[0] // 跨平台合并后统一走默认 bot
  for (let i = 0; i < future.length; i += CHUNK) {
    const pageSlots = future.slice(i, i + CHUNK)
    const buttons = await Promise.all(pageSlots.map(async d => {
      const pc = await getPlatformConfig(d.platform)
      return [{ text: formatReminderButtonLabel(d, pc), callback_data: `del_booked_${slotToken(d.ucode)}` }]
    }))
    const h = `📅 已预约提醒（${future.length} 条）${i === 0 ? '' : `\n（第 ${i / CHUNK + 1} 页）`}`
    const sent = await reminderBot.sendMessage(ADMIN_ID, h, { reply_markup: { inline_keyboard: buttons } })
    for (const d of pageSlots) {
      // 合并行把组内每条底层记录都登记到这条消息（关提醒时整组联动）
      for (const m of displayMembers(d)) {
        registerReminderMessage(m.ucode, sent.chat.id, sent.message_id, reminderBot)
      }
    }
  }
  // PR #58：发送侧补日志打点——汇总发了完全不落日志时，计数口径类改动
  // （如 PR #56）永远无法从日志证实。
  console.log(`[已预约提醒] 已发送汇总 ${future.length} 条`)
  return true
}

async function pushUpcomingReminder() {
  const res = await bookingApi('GET', '/api/booked/schedule')
  if (!res.data?.slots) return
  const future = res.data.slots.filter(s => s.reminderEnabled !== false)
  const now = Date.now()
  const imminent = future.filter(d => {
    const start = parseSlotStartDateTimeSafe(d)
    if (!start) return false
    const diffMin = (start.getTime() - now) / 60000
    return diffMin > 0 && diffMin <= 60 && !remindedSet.has(d.uid)
  })
  if (imminent.length === 0) return
  for (const d of imminent) remindedSet.add(d.uid)

  // 全部平台合并为一条消息推送，不再按平台分开
  imminent.sort((a, b) => {
    const ta = parseSlotStartDateTimeSafe(a)?.getTime() ?? 0
    const tb = parseSlotStartDateTimeSafe(b)?.getTime() ?? 0
    return ta - tb
  })

  const CHUNK = 10
  const reminderBot = bots[0] // 跨平台合并后统一走默认 bot
  for (let i = 0; i < imminent.length; i += CHUNK) {
    const pageSlots = imminent.slice(i, i + CHUNK)
    const lines = await Promise.all(pageSlots.map(async d => {
      const pc = await getPlatformConfig(d.platform)
      return formatSlotText(d, pc, { style: 'detail', showFee: true })
    }))
    const buttons = await Promise.all(pageSlots.map(async d => {
      const pc = await getPlatformConfig(d.platform)
      return [{ text: formatReminderButtonLabel(d, pc), callback_data: `del_booked_${slotToken(d.ucode)}` }]
    }))
    const h = `⏰ *即将开始（1小时内）*\n━━━━━━━━━━━━━━\n${lines.join('\n\n')}${i === 0 ? '' : `\n（第 ${i / CHUNK + 1} 页）`}`
    const sent = await reminderBot.sendMessage(ADMIN_ID, h, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons }
    })
    for (const d of pageSlots) {
      registerReminderMessage(d.ucode, sent.chat.id, sent.message_id, reminderBot)
    }
  }
  // PR #58：同汇总——发送侧补一行日志，含本次条数
  console.log(`[即将开始] 已发送提醒 ${imminent.length} 条`)
}

async function pushBookedReminderBySchedule() {
  const now = Date.now()
  // 调度是全局定时器，无平台上下文：取默认活动平台的合并配置
  const platform = await getActivePlatform()
  const intervalMs = await getBookedReminderIntervalMs(platform)
  if (now - lastBookedReminderAt < intervalMs) return
  const leadMs = await getBookedReminderLeadMs(platform)
  // 窗口外跳过时不更新 lastBookedReminderAt：最近一场进入 12h 窗口后，
  // 下一个 tick 即补发，之后仍按 intervalMs 的节奏推。
  if (await pushBookedReminder(leadMs)) lastBookedReminderAt = now
}

// ========================
// Quick actions（面板内联键盘 & 回复键盘托盘共用）
// ========================
async function quickRun(bot) {
  const platforms = await getPlatformsForBot(bot)
  await monitorApi('POST', '/api/run', { platforms })
}

async function quickStats(bot, chatId) {
  const res = await monitorApi('GET', '/api/stats')
  const parts = res.data?.parts || ['📊 暂无统计']
  for (const part of parts) await bot.sendMessage(chatId, part)
}

async function quickResume(bot, chatId) {
  await monitorApi('POST', '/api/resume')
  await bot.sendMessage(chatId, '▶️ 监控已恢复')
}

async function quickPause(bot, chatId) {
  await monitorApi('POST', '/api/pause')
  await bot.sendMessage(chatId, '⏸️ 监控已暂停')
}

async function quickStatus(bot, chatId) {
  try {
    const mRes = await monitorApi('GET', '/api/status')
    const pRes = await monitorApi('GET', '/api/places')
    const status = mRes.data
    const places = pRes.data?.places || []

    const placeLines = places.map(p =>
      `${p.enabled ? '🟢' : '⚪'} ${p.emoji} ${p.short}`
    )
    const text =
      `📊 *系统状态*\n━━━━━━━━━━━━━━\n` +
      `📡 监控：${status.running ? '运行中' : '已暂停'}\n` +
      `🤖 自动预约：${status.autoBooking ? '进行中' : '空闲'}\n` +
      `📋 当前列表：${status.slotCount} 条\n\n` +
      `🏟️ *场地*\n━━━━━━━━━━━━━━\n${placeLines.join('\n') || '（无）'}\n\n` +
      `⏱️ 间隔 ${status.interval || 45}s`
    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' })
  } catch (e) {
    await bot.sendMessage(chatId, `❌ 获取状态失败: ${e.message}`)
  }
}

// 预约记录（PR #39 起只列未来预约，近→远，/api/booked/schedule 已排序；
// PR #47 定版——取消功能换到原来铃铛按钮的位置上）：
// - 每条预订一行全宽按钮，标签沿用 PR #42 构成但去掉铃铛图标（场馆
//   emoji + 短名 + 面 + 完整日期 + 起止时间），不带金额（💰）与时长；
//   全宽保证日期时间不被截断。
// - 行本身就是取消入口：江户川/市川条目回调 cancel_site_（PR #48 行级
//   变身：只改键盘，被点行原位换成 [确认取消][返回] → 取消中反馈 →
//   成功删行并刷新计数/失败恢复原行 + alert）。市川原为 cancel_na_
//   占位（PR #47，只弹「无法在线取消」），市川官网取消上线后改走同一
//   条真取消流；历史消息上的 cancel_na_ 旧按钮在回调侧一并接入。
//   原 try_del_（删除本地记录）与独立 🚫 取消行、组间分隔行一并取消，
//   本视图不再产生 try_del_ / noop_sep。
// - 条目多时按 Telegram 按钮上限截断（一行一条 = 一条一个按钮），
//   被截条数在正文注明。
// - PR #57：江户川拼接场次在展示层合并回预订时的形态（booked-merge.js：
//   同日 + 同场馆 + 时间首尾相接 → 一条展示记录，计数同口径）；合并行
//   的取消在底层逐条执行、逐条以官网对账为准（executeGroupCancel），
//   部分成功只保留未取消的展示行。存储与官网同步不动。
// 短日期："12.03（木）" → "12/03（木）"；dateDisplay 缺失时由 ISO date 生成。
function shortRecordDate(d) {
  const disp = d.dateDisplay || formatDateDisplayFromIso(d.date) || d.date || ''
  return String(disp).replace(/^(\d{1,2})\.(\d{2})/, '$1/$2')
}

// 取消按钮短标识："12/03 B面"
function shortRecordTag(d) {
  const date = shortRecordDate(d).replace(/（.*$/, '')
  const court = displayCourt(d)
  return court ? `${date} ${court}` : date
}

// 记录行标签："🏆 谷河内 B面 · 12.03（木） 19-21"（无铃铛、无金额、无时长）
function formatRecordButtonLabel(d, platformConfig) {
  const meta = platformConfig.PLACE_MAP?.[d.place] || {}
  const placeShort = (meta.short || d.place || '').trim()
  const court = displayCourt(d)
  const t = formatTimeDisplay(d.time || `${d.start}-${d.end}`)
  const date = d.dateDisplay || formatDateDisplayFromIso(d.date) || d.date || ''
  return `${meta.emoji || '🎾'} ${placeShort} ${court} · ${date} ${t}`
}

// 组装按钮：一行一条全宽按钮，行本身即取消入口——江户川/市川都走
// cancel_site_（官网真取消确认流）。一条一个按钮，按钮总数逼近
// Telegram 上限（96）时截断，被截条数由调用方在正文说明。
async function buildFutureBookedButtons(list) {
  const rows = []
  let included = 0
  for (const d of list) {
    if (included >= 96) break
    const pc = await getPlatformConfig(d.platform)
    rows.push([{
      text: formatRecordButtonLabel(d, pc),
      callback_data: `cancel_site_${slotToken(d.ucode)}`
    }])
    included++
  }
  return { buttons: rows, included }
}

// 预约记录视图组装（正文 + 按钮）：新消息发送（sendFutureBooked）与
// PR #46 的原地重渲染（renderFutureBookedInPlace）共用，保证两处口径
// 完全一致。notice 非空时作为说明区首行（如取消结果回写）。
// 无未来预订时返回 null（由调用方决定发/改成什么文案）。
async function buildFutureBookedView(limit = Infinity, notice = '') {
  const res = await bookingApi('GET', '/api/booked/schedule')
  const slots = res.data?.slots || []
  if (slots.length === 0) return null
  // PR #57：计数与行数都按展示合并后的口径（江户川拼接场次合并为一条，
  // 与用户预订时看到的形态一致；底层记录条数对用户不可见）。
  const display = mergeBookedForDisplay(slots)
  const list = display.slice(0, limit)
  const { buttons, included } = await buildFutureBookedButtons(list)
  const notes = []
  if (notice) notes.push(notice)
  notes.push('点记录行即可「🚫 取消预约」（官网真取消）')
  if (included < list.length) notes.push(`…另有 ${list.length - included} 条未显示`)
  const text = `📚 预约记录（未来 ${included}/${display.length} 条）\n━━━━━━━━━━━━━━\n${notes.join('\n')}`
  return { text, buttons, included, total: display.length }
}

// 未来预订全量显示（PR #44 起去掉原先写死的 12 条上限——第 13 条曾被
// 静默截断、无入口可达）；唯一的截断只来自 Telegram 按钮上限（按整组，
// 在 buildFutureBookedButtons 内处理并在此注明未显示条数）。/booked 带
// 数字参数时按用户显式指定的条数截断。
async function sendFutureBooked(bot, chatId, limit = Infinity) {
  const view = await buildFutureBookedView(limit)
  if (!view) {
    await bot.sendMessage(chatId, '📚 暂无未来预约记录')
    return
  }
  await bot.sendMessage(chatId, view.text, { reply_markup: { inline_keyboard: view.buttons } })
}

// 把指定消息原地重渲染为预约记录列表（PR #46：取消确认卡的「返回」与
// 执行收尾共用——按当前数据重渲染为 PR #47 的单消息全量列表）。
async function renderFutureBookedInPlace(bot, chatId, messageId, notice = '') {
  const view = await buildFutureBookedView(Infinity, notice)
  if (!view) {
    await bot.editMessageText(notice ? `${notice}\n📚 暂无未来预约记录` : '📚 暂无未来预约记录', {
      chat_id: chatId,
      message_id: messageId
    })
    return
  }
  await bot.editMessageText(view.text, {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: view.buttons }
  })
}

async function quickBooked(bot, chatId) {
  try {
    await sendFutureBooked(bot, chatId)
  } catch (e) {
    await bot.sendMessage(chatId, `❌ 获取预约记录失败: ${e.message}`)
  }
}

// 记录时间窗（分钟）——Tennis Bear 活动重叠判定用
function recordWindowMinutes(d) {
  const m = String(d?.time || '').match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/)
  if (!m) return null
  return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) }
}

// PR #46 取消确认交互改版（用户实测痛点）：Telegram 没有带按钮的模态
// 弹窗，所以不用新消息确认卡，改「原地变身」——点 🚫 后把预约记录消息
// 本身编辑成确认卡，手指在哪确认就在哪，不用滑到聊天底部；点确认的
// 瞬间先回 toast 并把卡片改成「⏳ 正在取消」处理中状态（摘掉按钮防重复
// 点），不再出现点了没反应的空窗。
// PR #48 再改版（用户试了整卡变身后否决，亲自定版）：预约记录视图撤销
// 整卡变身，改「行级变身」——点某行只改键盘（editMessageReplyMarkup，
// 正文不动），被点那一行在原位置换成 [✅ 确认取消][↩️ 返回]；确认后该
// 行变「⏳ 取消中…」惰性按钮，成功就把该行从键盘删掉并刷新标题计数，
// 失败恢复原行 + show_alert。Tennis Bear 同场警告改随变身 toast 带出。
// 整卡路径（inplaceCancelCards / sendCancelConfirmCard 兜底）只保留兼容
// 历史消息上的旧确认卡，本视图不再产生。
// inplaceCancelCards 登记被变身成确认卡的消息（key=`chatId:messageId`
// → token）：cancel_back / cancel_go_ 据此区分原地卡与兜底新消息卡。
// 进程内存态，重启即失——丢失时两个回调自动退回旧行为（删卡 / 卡内
// 回写结果），流程不断。cancelInFlight 防同一条的确认被重复触发提交。
const inplaceCancelCards = new Map()
const cancelInFlight = new Set()
// 清空指定行内确认（PR #49）：同一条消息的确认清空只许一个在飞，防重复执行。
const rtgClearInFlight = new Set()

// Tennis Bear 同场校验（PR #39）：该记录的时段与 monitor /api/bear-day
// 的未来活动块重叠则返回 true；拿不到行程按无重叠处理，不阻断取消。
async function hasBearOverlap(record) {
  try {
    const res = await monitorApi('GET', `/api/bear-day?date=${encodeURIComponent(record.date)}`)
    const blocks = res.data?.success ? (res.data.blocks || []) : []
    const w = recordWindowMinutes(record)
    return !!(w && blocks.some(b => b.start < w.end && w.start < b.end))
  } catch { /* 拿不到行程就跳过提示 */ return false }
}

// 合并组取消执行（PR #57）：对组内每条底层记录逐个走现有单条取消接口
// （接口内部已回读官网列表验证消失），全部提交后以最新未来列表对账：
// 成员全部消失才算全成功；部分成员还在 → partial（附剩余成员的展示
// 记录，供调用方把行按真实时间段重排）；一个都没取消掉 → failure
// （msg 取首条失败原因）。绝不凭提交回执假报成功（PR #45 红线）。
async function executeGroupCancel(members) {
  const results = []
  for (const m of members) {
    const tk = slotToken(m.ucode || m.uid)
    try {
      const r = await bookingApi('POST', '/api/booked/cancel', { uid: tk })
      results.push({ member: m, ok: !!r.data?.success, msg: r.data?.message || '' })
    } catch (e) {
      results.push({ member: m, ok: false, msg: e.message })
    }
  }
  const tokenOf = m => slotToken(m.ucode || m.uid)
  let freshSlots = null
  try {
    const sres = await bookingApi('GET', '/api/booked/schedule')
    freshSlots = sres.data?.slots || []
  } catch (e) { /* 对账取不到：退回按逐条回执判定 */ }
  let remaining
  if (freshSlots) {
    const present = new Set(freshSlots.map(s => slotToken(s.ucode || s.uid)))
    remaining = members.filter(m => present.has(tokenOf(m)))
  } else {
    remaining = results.filter(r => !r.ok).map(r => r.member)
  }
  if (remaining.length === 0) {
    return { kind: 'success', msg: `已取消全部 ${members.length} 条官网预约` }
  }
  if (remaining.length === members.length) {
    const firstFail = results.find(r => !r.ok)
    return { kind: 'failure', msg: firstFail?.msg || '取消失败' }
  }
  const remainingSet = new Set(remaining.map(tokenOf))
  const doneLabels = members.filter(m => !remainingSet.has(tokenOf(m))).map(m => shortRecordTag(m)).join('、')
  const leftLabels = remaining.map(m => shortRecordTag(m)).join('、')
  const reason = results.find(r => !r.ok && remainingSet.has(tokenOf(r.member)))?.msg || '取消未生效'
  const notice = `部分取消：${doneLabels} 已取消；${leftLabels} 未取消（${reason}）`
  const remainingDisplays = freshSlots
    ? mergeBookedForDisplay(freshSlots).filter(d => displayMembers(d).some(m => remainingSet.has(tokenOf(m))))
    : []
  return { kind: 'partial', msg: notice, notice, remainingDisplays }
}

// ---- 行级变身的键盘手术（PR #48，纯函数，可单测） ----
// 找到含指定 callback_data 的行下标；找不到返回 -1。
function findKeyboardRowIndex(rows, callbackData) {
  if (!Array.isArray(rows)) return -1
  return rows.findIndex(row => Array.isArray(row) && row.some(b => b && b.callback_data === callbackData))
}

// 把含指定 callback_data 的整行换成 newRow；找不到返回 null。
function replaceKeyboardRow(rows, callbackData, newRow) {
  const idx = findKeyboardRowIndex(rows, callbackData)
  if (idx < 0) return null
  return rows.map((row, i) => (i === idx ? newRow : row))
}

// 把含指定 callback_data 的整行删掉；找不到返回 null。
function removeKeyboardRow(rows, callbackData) {
  const idx = findKeyboardRowIndex(rows, callbackData)
  if (idx < 0) return null
  return rows.filter((_, i) => i !== idx)
}

// 把含指定 callback_data 的一行换成多行（PR #57：合并行部分取消后，
// 未取消的底层记录按真实时间段重新成行）；找不到返回 null。
function replaceKeyboardRowWithRows(rows, callbackData, newRows) {
  const idx = findKeyboardRowIndex(rows, callbackData)
  if (idx < 0) return null
  return [...rows.slice(0, idx), ...newRows, ...rows.slice(idx + 1)]
}

// 行级确认行：[✅ 确认取消][↩️ 返回]（确认仍走唯一的 cancel_go_ 执行点）
function confirmCancelRow(token) {
  return [
    { text: '✅ 确认取消', callback_data: `cancel_go_${token}` },
    { text: '↩️ 返回', callback_data: `cancel_rowback_${token}` }
  ]
}

// 取消执行中的惰性行（防重复点；点中只回「正在取消中」提示）
function busyCancelRow(token) {
  return [{ text: '⏳ 取消中…', callback_data: `cancel_busy_${token}` }]
}

// 清空指定确认行（PR #49）：[✅ 确认清空][↩️ 返回]——rtg_clear 首击只把
// 按钮行换成这一行（不执行），确认走 rtg_clear_go 唯一执行点，返回走
// rtg_clear_back 只恢复原行。
function confirmClearRow() {
  return [
    { text: '✅ 确认清空', callback_data: 'rtg_clear_go' },
    { text: '↩️ 返回', callback_data: 'rtg_clear_back' }
  ]
}

// 清空指定原行：池子汇总消息的按钮与清空后收尾重渲染共用同一形态。
function clearTargetsRow() {
  return [{ text: '🗑️ 清空指定', callback_data: 'rtg_clear' }]
}

// 这块键盘是不是预约记录列表：任一行带 cancel_site_ / cancel_na_ 行按钮
// 即是（整卡确认卡只有 [确认取消][返回] 一行，据此与行级上下文区分）。
function isRecordsListRows(rows) {
  if (!Array.isArray(rows)) return false
  return rows.some(row => Array.isArray(row) && row.some(b => b && typeof b.callback_data === 'string' &&
    (b.callback_data.startsWith('cancel_site_') || b.callback_data.startsWith('cancel_na_'))))
}

// 单条记录的行按钮（与 buildFutureBookedButtons 同口径）：行恢复时重建用。
function buildRecordRowButton(record, platformConfig) {
  return {
    text: formatRecordButtonLabel(record, platformConfig),
    callback_data: `cancel_site_${slotToken(record.ucode)}`
  }
}

// 取消失败/异常后把「取消中/确认」行恢复成原预订行：按当前数据重建该行
// 按钮；记录已不在未来列表（如已开始）则直接删行，不留假按钮。
async function restoreCancelRow(bot, chatId, messageId, rows, token) {
  try {
    let newRows = null
    try {
      const res = await bookingApi('GET', '/api/booked/schedule')
      // PR #57：按展示合并口径重建——合并行恢复成合并行，单条仍是原行
      // （单条时展示记录即记录本身，行为与合并前一致）。
      const record = findDisplayByToken(mergeBookedForDisplay(res.data?.slots || []), token)
      if (record) {
        const pc = await getPlatformConfig(record.platform)
        const btn = buildRecordRowButton(record, pc)
        newRows = replaceKeyboardRow(rows, `cancel_busy_${token}`, [btn]) ||
          replaceKeyboardRow(rows, `cancel_go_${token}`, [btn])
      }
    } catch (e) { /* 取不到记录就走删行兜底 */ }
    if (!newRows) {
      newRows = removeKeyboardRow(rows, `cancel_busy_${token}`) ||
        removeKeyboardRow(rows, `cancel_go_${token}`)
    }
    if (newRows) {
      await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
        chat_id: chatId,
        message_id: messageId
      })
    }
  } catch (e) {
    console.warn('[cancel] 恢复行失败:', e.message)
  }
}

// 取消确认卡内容（文案 + 按钮）：新消息发送与原地变身共用（PR #48 起仅
// 作行级变身失败时的兜底与历史消息兼容）。场馆/日期/时间/金额 + 不可逆
// 提示；同日同时段对得上 Tennis Bear 未来活动时多一行提醒。
async function buildCancelConfirmCard(record) {
  const pc = await getPlatformConfig(record.platform)
  const bearNote = (await hasBearOverlap(record))
    ? '\n⚠️ 这场有 Tennis Bear 活动，场地取消后活动需另行处理'
    : ''
  // PR #57：合并行明示底层官网预约条数（取消在底层逐条执行，用户只看总数）
  const groupNote = record._groupCount > 1
    ? `\n📋 这是合并行，确认后将取消 ${record._groupCount} 条官网预约`
    : ''
  const text =
    `🚫 *确认取消预约？*\n━━━━━━━━━━━━━━\n` +
    `${formatSlotText(record, pc, { style: 'detail', showFee: true })}\n\n` +
    `⚠️ 取消后立即释放、不可恢复${groupNote}${bearNote}`
  return {
    text,
    replyMarkup: {
      inline_keyboard: [[
        { text: '✅ 确认取消', callback_data: `cancel_go_${slotToken(record.ucode)}` },
        { text: '↩️ 返回', callback_data: 'cancel_back' }
      ]]
    }
  }
}

async function sendCancelConfirmCard(bot, chatId, record) {
  const card = await buildCancelConfirmCard(record)
  await bot.sendMessage(chatId, card.text, {
    parse_mode: 'Markdown',
    reply_markup: card.replyMarkup
  })
}

async function quickSchedule(bot, chatId) {
  try {
    const res = await bookingApi('GET', '/api/booked/schedule')
    const slots = res.data?.slots || []
    if (slots.length === 0) {
      await bot.sendMessage(chatId, '📅 暂无未开始的预约')
      return
    }
    // PR #57：日程同样按展示合并计数/成行；合并行的提醒开关整组联动
    // （见 toggle_remind_ 处理分支）。
    const display = mergeBookedForDisplay(slots)
    const buttons = await Promise.all(display.map(async d => {
      const pc = await getPlatformConfig(d.platform)
      return [{
        text: formatToggleButtonLabel(d, pc),
        callback_data: `toggle_remind_${slotToken(d.ucode)}`
      }]
    }))
    await bot.sendMessage(chatId,
      `📅 预约日程（共 ${display.length} 条）\n━━━━━━━━━━━━━━\n点击切换提醒状态`,
      { reply_markup: { inline_keyboard: buttons } }
    )
  } catch (e) {
    await bot.sendMessage(chatId, `❌ 获取日程失败: ${e.message}`)
  }
}

// TennisBear 符合活动列表（数据来自监控机上的 tb-service 接口，静默扫描、点开才看）
// 展示口径（用户定）：两行一组——第一行题目+主催（文本），第二行按钮（日期时间+场地简写+人数+金额，点开活动页）
// 服务不可用时兜底：bot 直接跑一轮扫描（apps/tb-service/scan.js），保证按钮可用
function shortPlace(name) {
  const map = {
    '江戸川区スポーツランド': 'スポーツランド',
    '水辺のスポーツガーデン': '水辺',
    'J:COM北市川スポーツパーク': '北市川',
    'ふなばし三番瀬海浜公園': '三番瀬',
    '塩浜市民体育館': '塩浜',
    '菅野終末処理場テニスコート': '菅野',
    '福栄スポーツ広場テニスコート': '福栄',
    '塩焼中央公園テニスコート': '塩焼中央',
    '行徳中央公園テニスコート': '行徳中央'
  }
  if (map[name]) return map[name]
  return String(name || '').replace(/テニスコート$/, '').replace(/公園$/, '')
}

// 时间格式：与既有抢场按钮一致（截图样式）——08-10 零填充整点写法，有分钟才带分钟
function fmtTbTime(d, e) {
  const p = (x) => `${String(x.getHours()).padStart(2, '0')}${x.getMinutes() ? ':' + String(x.getMinutes()).padStart(2, '0') : ''}`
  return `${p(d)}-${p(e)}`
}

// ===== 活动整卡图（方案 B，用户 2026-12-05 定）：头像 + 第一行 + 信息行在服务器画成整卡图再发 =====
// 依赖服务器上的 ImageMagick（magick/convert）与随仓库发布的日语子集字体 assets/noto-jp-subset.ttf；
// 不可用或失败一律回退文字版（小预览）。成品按 (头像|文字) 缓存，重复点列表不重画。
const TB_FONT = require('path').join(__dirname, 'assets', 'noto-jp-subset.ttf')
const tbStripCache = new Map()
let tbMagickBin = undefined // undefined=未探测 null=不可用
let tbFontPathCache = null

// 字体随仓库以 base64 文本发布（二进制过不了发布通道），首次渲染时解码到临时目录
function tbFontPath() {
  if (tbFontPathCache) return tbFontPathCache
  const fs = require('fs'); const os = require('os'); const path = require('path')
  try {
    if (fs.existsSync(TB_FONT)) { tbFontPathCache = TB_FONT; return tbFontPathCache }
    const b64 = TB_FONT + '.b64'
    const out = path.join(os.tmpdir(), 'noto-jp-subset.ttf')
    if (!fs.existsSync(out) && fs.existsSync(b64)) {
      fs.writeFileSync(out, Buffer.from(fs.readFileSync(b64, 'utf8'), 'base64'))
    }
    if (fs.existsSync(out)) { tbFontPathCache = out; return tbFontPathCache }
  } catch {}
  return TB_FONT
}

async function tbFindMagick() {
  if (tbMagickBin !== undefined) return tbMagickBin
  const { execFile } = require('child_process')
  for (const bin of ['magick', 'convert']) {
    const ok = await new Promise(r => execFile(bin, ['-version'], { timeout: 5000 }, e => r(!e)))
    if (ok) { tbMagickBin = bin; return bin }
  }
  tbMagickBin = null
  return null
}

// 文字层：单独渲染后 -trim 到墨迹边界，返回墨迹的真实宽高——定位一律按墨迹算，
// 不再靠 annotate 基线偏移猜位置（服务器 IM 版本/字体度量差异曾让整块文字下沉，用户三度指出）
async function tbTextLayer(bin, font, text, size, fill, dir, tag, strokeW = 0) {
  const fs = require('fs'); const path = require('path')
  const { execFile } = require('child_process')
  const run = (args) => new Promise((resolve, reject) => execFile(bin, args, { timeout: 15000 }, e => e ? reject(e) : resolve()))
  const raw = path.join(dir, `${tag}-raw.png`)
  const out = path.join(dir, `${tag}.png`)
  const draw = ['-size', '1100x160', 'xc:none', '-font', font, '-pointsize', String(size), '-fill', fill]
  if (strokeW > 0) draw.push('-stroke', fill, '-strokewidth', String(strokeW)) // 伪粗体：同色细描边加粗（子集字体只有常规字重）
  draw.push('-gravity', 'northwest', '-annotate', '+4+110', text, raw)
  await run(draw)
  // 裁切框 %@ = 墨迹在原画布的位置；基线在原画布 y=110，由此算墨迹的基线上/下高度，供多层拼行对齐基线
  const geom = await new Promise((resolve, reject) => execFile(bin, [raw, '-trim', '-format', '%@', 'info:'], { timeout: 15000 }, (e, so) => e ? reject(e) : resolve(String(so).trim())))
  const mm = /(\d+)x(\d+)\+(\d+)\+(\d+)/.exec(geom)
  await run([raw, '-trim', '+repage', out])
  const buf = fs.readFileSync(out)
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20)
  const top = mm ? parseInt(mm[4], 10) : 110 - h
  return { file: out, w, h, above: 110 - top, below: h - (110 - top) }
}

async function tbRenderCard(m, head, infoMain, infoTail) {
  try {
    const bin = await tbFindMagick()
    if (!bin || !m.organizerImage) return null
    const key = `${m.organizerImage}|${head}|${infoMain}|${infoTail}`
    const hit = tbStripCache.get(key)
    if (hit) return hit
    const fs = require('fs'); const os = require('os'); const path = require('path')
    const { execFile } = require('child_process')
    const run = (args) => new Promise((resolve, reject) => execFile(bin, args, { timeout: 15000 }, e => e ? reject(e) : resolve()))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbcard-'))
    try {
      const res = await fetch(m.organizerImage, { signal: AbortSignal.timeout(10000) })
      if (!res.ok) return null
      const av = path.join(dir, 'av.img')
      fs.writeFileSync(av, Buffer.from(await res.arrayBuffer()))
      // 列表行结构（用户定稿）：左圆角方头像，右列两行；第一行墨迹顶边与头像上沿对准（用户明示）。
      // 主次：第一行中灰稍小；第二行深色稍大，尾部的小时数与金额再放大一号并伪粗体（用户定）。
      // 背景透明（xc:none）。字号先按估宽给，再按墨迹实测宽收敛（右列预算 594）
      const font = tbFontPath()
      const BUDGET = 594
      const unitsOf = (s) => [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0xFF ? 1 : 0.55), 0)
      const infoAll = infoMain + infoTail
      let sizeC = Math.max(20, Math.min(30, Math.floor(BUDGET / Math.max(unitsOf(infoAll), 1))))
      let sizeTail = sizeC + 2
      const renderRow = async () => {
        const sw = Math.max(0.6, sizeTail * 0.03)
        const main = await tbTextLayer(bin, font, infoMain, sizeC, '#1F1B16', dir, 's')
        const tail = await tbTextLayer(bin, font, infoTail, sizeTail, '#1F1B16', dir, 'x', sw)
        return { main, tail }
      }
      // 拼行接缝补偿：整行渲染时「・」与后面的数字之间有约 0.38×字号的自然字距（全角点的右侧边距），
      // 分层按墨迹边缘拼接会把它吃掉（实测 26 号字约 10px），必须加回，否则点和数字挤在一起
      const jGap = () => Math.round(sizeC * 0.38)
      let { main, tail } = await renderRow()
      while (main.w + jGap() + tail.w > BUDGET && sizeC > 15) { sizeC -= 1; sizeTail -= 1; ({ main, tail } = await renderRow()) }
      let sizeT = Math.max(19, Math.min(32, Math.floor(BUDGET / Math.max(unitsOf(head), 1)), sizeC - 2))
      let title = await tbTextLayer(bin, font, head, sizeT, '#6E6A63', dir, 't')
      while (title.w > BUDGET && sizeT > 15) { sizeT -= 2; title = await tbTextLayer(bin, font, head, sizeT, '#6E6A63', dir, 't') }
      const gap = Math.round(sizeT * 0.55)
      const rowH = Math.max(main.above, tail.above) + Math.max(main.below, tail.below)
      const blockH = title.h + gap + rowH
      const avTop = blockH <= 76 ? 16 : Math.round((blockH - 76) / 2) + 16
      const H = avTop + Math.max(76, blockH) + 16
      const rowTop = avTop + title.h + gap
      const out = path.join(dir, 'card.png')
      const args = [
        '-size', `720x${H}`, 'xc:none',
        '(', av, '-resize', '76x76^', '-gravity', 'center', '-extent', '76x76',
          '(', '-size', '76x76', 'xc:black', '-fill', 'white', '-draw', 'roundrectangle 0,0 75,75 16,16', ')',
          '-alpha', 'off', '-compose', 'CopyOpacity', '-composite', ')',
        '-compose', 'Over', // 括号内的 CopyOpacity 会泄漏到外层，必须重置，否则外层合成只剩遮罩
        '-gravity', 'northwest', '-geometry', `+16+${avTop}`, '-composite',
        title.file, '-gravity', 'northwest', '-geometry', `+110+${avTop}`, '-composite',
        main.file, '-gravity', 'northwest', '-geometry', `+110+${rowTop}`, '-composite',
        tail.file, '-gravity', 'northwest', '-geometry', `+${110 + main.w + jGap()}+${rowTop + (main.above - tail.above)}`, '-composite',
        out
      ]
      await run(args)
      const buf = fs.readFileSync(out)
      if (tbStripCache.size > 200) tbStripCache.clear()
      tbStripCache.set(key, buf)
      return buf
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  } catch { return null }
}

// 一场一条消息：合成图横幅（头像+第一行）+ caption 文本链接直达活动页；合成不可用时回退纯文字行
async function sendTbList(bot, chatId, matches, foot) {
  if (matches.length === 0) {
    await bot.sendMessage(chatId, `TennisBear 符合活动\n当前没有符合条件的活动\n${foot}`)
    return
  }
  const list = matches.slice(0, 40)
  const more = matches.length > 40 ? `（还有 ${matches.length - 40} 场未列出）` : ''
  await bot.sendMessage(chatId, `TennisBear 符合活动（共 ${matches.length} 场）${more}\n${foot}`)
  for (const m of list) {
    const d = new Date(m.start)
    const e = new Date(m.end)
    const wd = '日月火水木金土'[d.getDay()]
    // 祝日补充标记（用户定）：祝日时星期后加「祝」，如（月祝）；scan 侧已带 holiday 名
    // 信息行拆两段：尾段（小时数+金额）在卡图里放大加粗（用户定），btn 为整行（回退文字用）
    const infoMain = `${shortPlace(m.place)} ${d.getMonth() + 1}.${d.getDate()}（${wd}${m.holiday ? '祝' : ''}）${fmtTbTime(d, e)}・${m.seats}・`
    const infoTail = `${m.hours}h・${m.price}円`
    const btn = infoMain + infoTail
    // 第一行（用户定）：主催名｜关键词｜场地类型；都提不到时才回退完整题目
    // 整卡版（用户 2026-12-05 定）：头像+第一行+信息行全画进卡图；caption 只放信息行且整行做成
    // text_link 直达活动页（点文字行跳转、无弹框、不露原始 URL）。图片本身点击只能开看图器，
    // Telegram 不给 bot 挂跳转——这是平台限制。合成不可用时回退纯文字三行（链接行兜底）。
    const head = [m.organizer, (m.keywords || []).join('・'), m.surface].filter(Boolean).join('｜') || m.title
    let sent = false
    const card = await tbRenderCard(m, head, infoMain, infoTail)
    if (card) {
      try {
        // caption 直接放原始 URL（用户 2026-12-05 定）：可见链接在 Telegram 直达不弹框；
        // 文字伪装链接（text_link 实体/URL 按钮）因目的地不可见，客户端会弹二次确认——不用。
        await bot.sendPhoto(chatId, card, { caption: m.url })
        sent = true
      } catch { sent = false }
    }
    if (!sent) {
      await bot.sendMessage(chatId, `${head}\n${btn}\n${m.url}`, { disable_web_page_preview: true })
    }
    await new Promise(r => setTimeout(r, 150))
  }
}

async function quickTbMatches(bot, chatId) {
  const hh = (x) => `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`
  try {
    const [st, res] = await Promise.all([
      tbApi('GET', '/api/tb/status'),
      tbApi('GET', '/api/tb/matches')
    ])
    const matches = res.data?.matches || []
    const info = st.data || {}
    const asOf = info.lastRunAt ? new Date(info.lastRunAt) : null
    const asOfTxt = asOf ? `${asOf.getMonth() + 1}/${asOf.getDate()} ${hh(asOf)}` : '—'
    await sendTbList(bot, chatId, matches, `上次扫描 ${asOfTxt}，每 ${info.intervalMinutes || 60} 分钟一轮`)
  } catch (e) {
    try {
      await bot.sendMessage(chatId, 'TennisBear 扫描服务未就绪，正在实时扫描，稍等…')
      const { execFile } = require('child_process')
      const scanPath = require('path').join(__dirname, '../tb-service/scan.js')
      const stdout = await new Promise((resolve, reject) => {
        execFile('node', [scanPath, '--json'], { maxBuffer: 16 * 1024 * 1024, timeout: 240000 }, (err, out) => err ? reject(err) : resolve(out))
      })
      const { matches } = JSON.parse(stdout.toString())
      matches.sort((a, b) => a.start.localeCompare(b.start))
      const now = new Date()
      await sendTbList(bot, chatId, matches, `实时扫描 ${now.getMonth() + 1}/${now.getDate()} ${hh(now)}`)
    } catch (e2) {
      const detail = (e2 && (e2.message || (e2.errors || []).map(x => x.message).join('; '))) || String(e2)
      await bot.sendMessage(chatId, `获取 TennisBear 活动失败: ${detail}`)
    }
  }
}

// epoch ms → JST HH:MM（候选池截至时间文案用）
function fmtAsOfHHMM(ts) {
  if (!ts) return ''
  const d = new Date(Number(ts) + 9 * 3600 * 1000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

// 候选池截至文案（PR #40 分片版，与 monitor 口径一致）：两片时间一致 → 单个截至；
// 不一致 → 分开标注（周末/祝日截至 X、工作日晚场截至 Y）。
function fmtPoolAsOfText(weekendAsOf, weekdayAsOf, generatedAt) {
  if (weekendAsOf && weekdayAsOf && weekendAsOf !== weekdayAsOf) {
    return `周末/祝日截至 ${fmtAsOfHHMM(weekendAsOf)}、工作日晚场截至 ${fmtAsOfHHMM(weekdayAsOf)} 的扫描`
  }
  const t = weekendAsOf || weekdayAsOf || generatedAt
  return t ? `截至 ${fmtAsOfHHMM(t)} 的扫描` : ''
}

// 放号指定抢单（PR #34；PR #40 改即时查看）：/pool 与面板「🎯 次月抢场」共用——
// 查看已存候选池（池子由 monitor 定时扫描自动刷新，这里不触发任何扫描，
// monitor 直接推送池子消息；空池时 monitor 已发原因说明，这里不再重复发）
async function quickReleasePool(bot, chatId) {
  try {
    const res = await monitorApi('POST', '/api/release/pool/view', {})
    const d = res.data || {}
    if (!d.success) {
      await bot.sendMessage(chatId, `❌ 候选池打开失败：${d.message || '未知错误'}`)
      return
    }
    if (!d.empty) {
      const asOf = fmtPoolAsOfText(d.weekendAsOf, d.weekdayAsOf, d.generatedAt)
      await bot.sendMessage(chatId,
        `🎯 上面是候选池${asOf ? `（${asOf}）` : ''}，点 🎯 标记要抢的场次（12:00 只抢已指定的）。`)
    }
  } catch (e) {
    await bot.sendMessage(chatId, `❌ 候选池打开失败: ${e.message}`)
  }
}

// 放号指定抢单（PR #34）：/targets 与面板「📋 指定名单」共用——查看当前指定名单
// PR #50：每条指定带一个单条移除按钮（点即摘除入档，不加确认——窗口前可从
// 池子重新指定，且移除有存档；与 PR #49 整表清空的行内确认相区别）。名单
// 数据拉取与视图组装抽成下面的 fetchReleaseTargetsData /
// buildReleaseTargetsView，rtg_rm_ 摘除后原地刷新同一条消息时复用。
async function quickReleaseTargets(bot, chatId) {
  try {
    const d = await fetchReleaseTargetsData()
    const view = await buildReleaseTargetsView(d)
    await bot.sendMessage(chatId, view.text, {
      parse_mode: 'Markdown',
      ...(view.keyboard.length ? { reply_markup: { inline_keyboard: view.keyboard } } : {})
    })
  } catch (e) {
    await bot.sendMessage(chatId, `❌ 获取指定名单失败: ${e.message}`)
  }
}

// 指定名单数据（monitor GET /api/release/targets，全文唯一调用点）
async function fetchReleaseTargetsData() {
  const res = await monitorApi('GET', '/api/release/targets')
  return res.data || {}
}

// 单条移除按钮标签：「✖ 01/16 谷河内 Ａ面 8-10」
function formatTargetRemoveLabel(t, platformConfig) {
  const meta = platformConfig.PLACE_MAP?.[t.place] || {}
  const placeShort = (meta.short || t.place || '').trim()
  const mmdd = t.date ? String(t.date).slice(5).replace('-', '/') : (t.dateDisplay || '')
  const time = formatTimeDisplay(t.time || `${t.start || ''}-${t.end || ''}`)
  return `✖ ${mmdd} ${placeShort}${displayCourt(t)} ${time}`.replace(/\s+/g, ' ').trim()
}

// 名单视图组装（正文 + 单条移除按钮键盘）：首次发送与摘除后刷新共用
async function buildReleaseTargetsView(d) {
  const targets = d.targets || []
  const lines = targets.map(t => `· ${t.dateDisplay || t.date} ${t.time || ''} ${t.place || ''}${t.court || ''}`)
  const poolText = d.pool
    ? `候选池：${d.pool.count} 个 · 可指定 ${d.pool.displayCount ?? '-'} 个（周末/祝日 ${d.pool.weekendCount ?? '-'} + 平日 19 点起 ${d.pool.displayCount != null && d.pool.weekendCount != null ? d.pool.displayCount - d.pool.weekendCount : '-'}）（${fmtPoolAsOfText(d.pool.weekendAsOf, d.pool.weekdayAsOf, d.pool.generatedAt)}）`
    : '候选池：尚未生成（扫描到下月格子后自动生成）'
  // 名单已空但当月有存档 = 窗口已结束自动归档，如实说明（PR #40）
  const archivedText = targets.length === 0 && d.archivedCount > 0
    ? `\n📦 本月窗口已结束，名单已归档清空（存档 ${d.archivedCount} 条）`
    : ''
  // 本窗开抢进度（PR #50）：终局条目开抢时已即时出名单，进度取自当月存档的
  // 结果标签计数（monitor grabProgress）；没有已处理条目时不显示这行
  const gp = d.grabProgress || {}
  const progressText = gp.processed > 0
    ? `\n本窗已处理 ${gp.processed}（订成 ${gp.booked || 0} · 被抢走 ${gp.taken || 0} · 剔除 ${gp.dropped || 0}）`
    : ''
  const text = `🎯 *放号指定名单（${d.month || ''}）*\n━━━━━━━━━━━━━━\n已指定 ${targets.length} 个${targets.length ? `：\n${lines.join('\n')}` : '（一个都没指定，12:00 不会自动抢）'}${progressText}${archivedText}\n${poolText}`
  const keyboard = []
  if (targets.length) {
    const cfgByPlatform = {}
    for (const t of targets) {
      const pn = t.platform || 'edogawa'
      if (!(pn in cfgByPlatform)) {
        try { cfgByPlatform[pn] = await getPlatformConfig(pn) } catch { cfgByPlatform[pn] = {} }
      }
      keyboard.push([{ text: formatTargetRemoveLabel(t, cfgByPlatform[pn]), callback_data: `rtg_rm_${slotToken(t.ucode)}` }])
    }
  }
  return { text, keyboard }
}

// ========================
// Commands
// ========================
function registerHandlers(bot) {
  bot.setMyCommands([
    { command: 'run', description: '🚀 立即扫描' },
    { command: 'listplace', description: '📍 场地开关' },
    { command: 'schedule', description: '📅 预约日程' },
    { command: 'h2', description: '⏱️ 连续 2h 空位' },
    { command: 'h3', description: '⏱️ 连续 3h 空位' },
    { command: 'tbear', description: '🎾 TennisBear 符合活动' },
    { command: 'panel', description: '🎛️ 控制面板' },
    { command: 'config', description: '⚙️ 查看配置' },
    { command: 'log', description: '📋 查看日志' },
    { command: 'help', description: '❓ 帮助' }
  ])

  // 每个 bot 各自的控制面板键盘实例（闭包），当前内容相同，后续可按平台各自定制
  const buildPanelKeyboard = () => ({
    inline_keyboard: [
      [
        { text: '📊 系统状态', callback_data: 'quick_status' },
        { text: '📈 抢场统计', callback_data: 'quick_stats' }
      ],
      [
        { text: '📅 预约日程', callback_data: 'quick_schedule' },
        { text: '📚 预约记录', callback_data: 'quick_booked' }
      ],
      [
        { text: '🎯 次月抢场', callback_data: 'quick_release_pool' },
        { text: '📋 指定名单', callback_data: 'quick_release_targets' }
      ],
      [
        { text: '⏸️ 暂停监控', callback_data: 'quick_pause' },
        { text: '▶️ 恢复监控', callback_data: 'quick_resume' }
      ],
      [
        { text: '⏱️ 连续2h', callback_data: 'quick_min2' },
        { text: '⏱️ 连续3h', callback_data: 'quick_min3' }
      ],
      [
        { text: '🎾 活动列表', callback_data: 'quick_tbear' }
      ]
    ]
  })

  // 回复键盘托盘：输入区上方常驻按钮，点击直接把面板动作当文本发出
  const buildPanelTray = () => ({
    keyboard: [
      [{ text: '📊 系统状态' }, { text: '📈 抢场统计' }],
      [{ text: '📅 预约日程' }, { text: '📚 预约记录' }],
      [{ text: '🎯 次月抢场' }, { text: '📋 指定名单' }],
      [{ text: '⏸️ 暂停监控' }, { text: '▶️ 恢复监控' }],
      [{ text: '⏱️ 连续2h' }, { text: '⏱️ 连续3h' }],
      [{ text: '🎾 活动列表' }]
    ],
    resize_keyboard: true
  })

  bot.onText(/\/panel/, async (msg) => {
    if (!isAdmin(msg)) return

    await bot.sendMessage(
      msg.chat.id,
      '🎛️ *控制面板*\n━━━━━━━━━━━━━━\n选择操作：',
      {
        parse_mode: 'Markdown',
        reply_markup: buildPanelKeyboard()
      }
    )
    // 弹出输入区上方的常驻按钮托盘
    await bot.sendMessage(msg.chat.id, '👇 也可点击下方按钮直接操作', {
      reply_markup: buildPanelTray()
    })
  })

  // 托盘按钮点击 → 直接执行对应动作（无需走面板内联键盘）
  const trayActions = {
    '📊 系统状态': quickStatus,
    '📈 抢场统计': quickStats,
    '📅 预约日程': quickSchedule,
    '📚 预约记录': quickBooked,
    '🎯 次月抢场': quickReleasePool,
    '📋 指定名单': quickReleaseTargets,
    '⏸️ 暂停监控': quickPause,
    '▶️ 恢复监控': quickResume,
    '⏱️ 连续2h': (bot, chatId) => showMinPlacePicker(bot, chatId, 2),
    '⏱️ 连续3h': (bot, chatId) => showMinPlacePicker(bot, chatId, 3),
    '🎾 活动列表': quickTbMatches
  }
  bot.onText(/^(📊 系统状态|📈 抢场统计|📅 预约日程|📚 预约记录|🎯 次月抢场|📋 指定名单|⏸️ 暂停监控|▶️ 恢复监控|⏱️ 连续2h|⏱️ 连续3h|🎾 活动列表)$/, async (msg) => {
    if (!isAdmin(msg)) return
    await trayActions[msg.text]?.(bot, msg.chat.id)
  })

  bot.onText(/\/run/, async (msg) => {
    if (!isAdmin(msg)) return
    const statusMsg = await bot.sendMessage(msg.chat.id, `🚀 *手动执行监控*\n━━━━━━━━━━━━━━\n⏳ 正在抓取最新数据...`, { parse_mode: 'Markdown' })
    const platforms = await getPlatformsForBot(bot)
    // 状态消息随 run 一起交给 monitor 收尾（PR #53）：有结果删掉、全无结果
    // 原地改成「暂无可预约」，不再留一条永远"正在抓取"的消息
    const statusMessage = statusMsg?.message_id
      ? { chatId: msg.chat.id, messageId: statusMsg.message_id }
      : undefined
    const res = await monitorApi('POST', '/api/run', { platforms, statusMessage })
    // 忙碌排队回执（PR #54）：monitor 没立即执行而是排队时，把状态消息
    // 原地改成「已排队」；未排队时什么都不做，仍由 monitor 按 PR #53
    // 生命周期收尾这条消息（真正开扫时 monitor 会把排队消息改回
    // 「正在抓取」文案并建组，bot 侧不用管）
    if (res.data?.queued) {
      const text = res.data?.duplicate
        ? `⏳ *已排队*\n━━━━━━━━━━━━━━\n已有一次扫描在排队，全部任务完成后自动执行`
        : `⏳ *已排队*\n━━━━━━━━━━━━━━\n当前有任务在执行（${(res.data?.reasons || []).join('、') || '系统忙'}），已排队，完成后自动扫描`
      try {
        await bot.editMessageText(text, {
          chat_id: msg.chat.id,
          message_id: statusMsg.message_id,
          parse_mode: 'Markdown'
        })
      } catch (e) {
        console.log('[telegram-bot] /run 排队回执改文案失败:', e.message)
      }
    }
  })

  // 放号指定抢单（PR #34）：/pool 即时查看已存候选池（带 🎯 指定按钮，PR #40）；/targets 查看当前指定名单
  // 与控制面板「🎯 次月抢场」/「📋 指定名单」共用同一函数（PR #35）
  bot.onText(/\/tbear/, async (msg) => {
    if (!isAdmin(msg)) return
    await quickTbMatches(bot, msg.chat.id)
  })

  bot.onText(/\/pool/, async (msg) => {
    if (!isAdmin(msg)) return
    await quickReleasePool(bot, msg.chat.id)
  })

  bot.onText(/\/targets/, async (msg) => {
    if (!isAdmin(msg)) return
    await quickReleaseTargets(bot, msg.chat.id)
  })
  
  bot.onText(/\/pause/, async (msg) => {
    if (!isAdmin(msg)) return
    await monitorApi('POST', '/api/pause')
    await bot.sendMessage(msg.chat.id, '⏸️ *监控已暂停*\n━━━━━━━━━━━━━━\n不会再自动刷新')
  })
  
  bot.onText(/\/resume/, async (msg) => {
    if (!isAdmin(msg)) return
    await monitorApi('POST', '/api/resume')
    await bot.sendMessage(msg.chat.id, `▶️ *监控已恢复*\n━━━━━━━━━━━━━━\n每 ${process.env.MONITOR_INTERVAL || 45}s 执行一次`, { parse_mode: 'Markdown' })
  })
  
  bot.onText(/\/status/, async (msg) => {
    if (!isAdmin(msg)) return
    try {
      const mRes = await monitorApi('GET', '/api/status')
      const pRes = await monitorApi('GET', '/api/places')
      const status = mRes.data
      const places = pRes.data?.places || []
  
      const placeLines = places.map(p =>
        `${p.enabled ? '🟢' : '⚪'} ${p.emoji} ${p.short}`
      )
  
      const statusText =
        `📊 *系统状态*\n━━━━━━━━━━━━━━\n` +
        `📡 监控：${status.running ? '运行中' : '已暂停'}\n` +
        `🤖 自动预约：${status.autoBooking ? '进行中' : '空闲'}\n` +
        `📋 当前列表：${status.slotCount} 条\n\n` +
        `🏟️ *场地*\n━━━━━━━━━━━━━━\n${placeLines.join('\n') || '（无）'}\n\n` +
        `⏱️ 间隔 ${status.interval || 45}s`
      await bot.sendMessage(msg.chat.id, statusText, {
        parse_mode: 'Markdown',
        reply_markup: buildPanelKeyboard()
      })
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取状态失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/booked(?: (\d+))?/, async (msg, match) => {
    if (!isAdmin(msg)) return
    // 不带参数 = 全量显示；带数字才按显式指定的条数截断
    const limit = match?.[1] ? Math.max(1, Math.min(100, Number(match[1]))) : Infinity
    try {
      await sendFutureBooked(bot, msg.chat.id, limit)
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取预约记录失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/schedule/, async (msg) => {
    if (!isAdmin(msg)) return
    try {
      const res = await bookingApi('GET', '/api/booked/schedule')
      const slots = res.data?.slots || []
      if (slots.length === 0) {
        await bot.sendMessage(msg.chat.id, '📅 暂无未开始的预约')
        return
      }
      const buttons = await Promise.all(slots.map(async d => {
        const pc = await getPlatformConfig(d.platform)
        return [{
          text: formatToggleButtonLabel(d, pc),
          callback_data: `toggle_remind_${slotToken(d.ucode)}`
        }]
      }))
      await bot.sendMessage(msg.chat.id,
        `📅 预约日程（共 ${slots.length} 条）\n━━━━━━━━━━━━━━\n点击切换提醒状态`,
        { reply_markup: { inline_keyboard: buttons } }
      )
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取预约日程失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/listplace/, async (msg) => {
    if (!isAdmin(msg)) return
    try {
      const res = await monitorApi('GET', '/api/places')
      const places = filterPlacesByBot(res.data?.places || [], bot)
      const rows = places.map(p => ([
        { text: `${p.enabled ? '🟢' : '⚪'} ${p.emoji} ${p.short}`, callback_data: 'noop' },
        { text: p.enabled ? '⏸️ 关闭' : '▶️ 开启',
          callback_data: `${p.enabled ? 'disable' : 'enable'}|${p.platform}|${p.name}` }
      ]))
      await bot.sendMessage(msg.chat.id,
        `📍 *场地开关*\n━━━━━━━━━━━━━━\n右侧按钮开关监控（不删场地，立即生效）`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: rows }
        })
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取场地列表失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/h2\b/, async (msg) => {
    if (!isAdmin(msg)) return
    await showMinPlacePicker(bot, msg.chat.id, 2)
  })

  bot.onText(/\/h3\b/, async (msg) => {
    if (!isAdmin(msg)) return
    await showMinPlacePicker(bot, msg.chat.id, 3)
  })

  bot.onText(/\/stats/, async (msg) => {
    if (!isAdmin(msg)) return
    try {
      const res = await monitorApi('GET', '/api/stats')
      const parts = res.data?.parts || ['📊 暂无统计数据']
      for (let i = 0; i < parts.length; i++) {
        const prefix = parts.length > 1 ? `(${i + 1}/${parts.length}) ` : ''
        await bot.sendMessage(msg.chat.id, prefix + parts[i])
      }
      await bot.sendMessage(msg.chat.id, '👇 快捷操作', { reply_markup: buildPanelKeyboard() })
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取统计失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/log(?: (\d+))?/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const n = Number(match[1] || 50)
    try {
      const res = await monitorApi('GET', `/api/log?n=${n}`)
      const lines = res.data?.lines || []
      const text = lines.join('\n')
      if (!text || text.length === 0) {
        await bot.sendMessage(msg.chat.id, '📜 暂无日志')
        return
      }
      if (text.length > 3500) {
        // Send as file if too long
        await bot.sendMessage(msg.chat.id, '📜 日志过长，直接发送...')
        // Just send truncate
        await bot.sendMessage(msg.chat.id, text.slice(-3500))
      } else {
        await bot.sendMessage(msg.chat.id, text)
      }
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取日志失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/config$/, async (msg) => {
    if (!isAdmin(msg)) return
    try {
      const res = await monitorApi('GET', '/api/status')
      const { global, platforms } = res.data?.config || { global: {}, platforms: {} }
      const chunks = chunkText(JSON.stringify({ global, platforms }, null, 2))
      for (let i = 0; i < chunks.length; i++) {
        const header = chunks.length === 1
          ? '⚙️ 当前配置：\n\n'
          : `⚙️ 当前配置（第 ${i + 1}/${chunks.length} 段）\n━━━━━━━━━━━━━━\n`
        await bot.sendMessage(msg.chat.id, header + chunks[i])
      }
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 获取配置失败: ${e.message}`)
    }
  })
  
  bot.onText(/\/set (\S+) (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const { platform: argPlatform, rest: key } = splitPlatformArg(match[1])
    let value = match[2]
    try {
      if (value === 'true') value = true
      else if (value === 'false') value = false
      else if (!isNaN(value)) value = Number(value)
      else if (value.startsWith('[')) value = JSON.parse(value)
  
      // 未指定平台时：全局配置项写 global，其余写到默认活动平台
      let platform = argPlatform === 'global' ? undefined : argPlatform
      if (!platform) {
        const globalKeys = Object.keys(await getGlobalConfig())
        platform = globalKeys.includes(key) ? undefined : (await getActivePlatform())
      }
  
      const body = { key, value }
      if (platform) body.platform = platform
      await monitorApi('POST', '/api/config/set', body)
      const where = platform ? `（${platform}）` : '（全局）'
      await bot.sendMessage(msg.chat.id, `✅ 配置已更新 ${where}\n━━━━━━━━━━━━━━\n${key} = ${JSON.stringify(value)}`)
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 修改失败：${e.message || e}`)
    }
  })
  
  bot.onText(/\/addplace (.+?) (.+?) (.+?) (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const { platform: argPlatform, rest: name } = splitPlatformArg(match[1])
    const [, , short, emoji, bike] = match
    try {
      const platform = argPlatform || (await getActivePlatform())
      if (!platform) throw new Error('未找到启用的平台，请先启用或加 平台: 前缀')
      await monitorApi('POST', '/api/places/add', { platform, name, short, emoji, bike })
      await bot.sendMessage(msg.chat.id,
        `✅ *已添加场地*（${platform}） ━━━━━━━━━━━━━━ ${emoji} ${short} 📍 ${name} 🚴 ${bike}`,
        { parse_mode: 'Markdown' })
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 添加失败：${e.message}`)
    }
  })
  
  bot.onText(/\/removeplace (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const { platform: argPlatform, rest: name } = splitPlatformArg(match[1].trim())
    try {
      const platform = argPlatform || (await getActivePlatform())
      if (!platform) throw new Error('未找到启用的平台，请先启用或加 平台: 前缀')
      await monitorApi('POST', '/api/places/remove', { platform, name })
      await bot.sendMessage(msg.chat.id,
        `🗑️ *已删除场地*（${platform}） ━━━━━━━━━━━━━━ 📍 ${name}`,
        { parse_mode: 'Markdown' })
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 删除失败：${e.message}`)
    }
  })
  
  bot.onText(/\/enableplace (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const { platform: argPlatform, rest: name } = splitPlatformArg(match[1].trim())
    try {
      const platform = argPlatform || (await getActivePlatform())
      if (!platform) throw new Error('未找到启用的平台，请先启用或加 平台: 前缀')
      const res = await monitorApi('POST', '/api/places/toggle', { platform, place: name })
      const placesRes = await monitorApi('GET', '/api/places')
      const place = (placesRes.data?.places || []).find(p => p.name === name)
      const meta = place || {}
      if (res.data?.enabled) {
        await bot.sendMessage(msg.chat.id,
          `✅ *已开启监控*（${platform}）\n━━━━━━━━━━━━━━\n${meta.emoji || ''} ${meta.short || name}\n📍 ${name}`,
          { parse_mode: 'Markdown' })
      } else {
        await bot.sendMessage(msg.chat.id, `⚠️ 操作完成，当前状态：${res.data?.enabled ? '开启' : '关闭'}`)
      }
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 操作失败：${e.message}`)
    }
  })
  
  bot.onText(/\/disableplace (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return
    const { platform: argPlatform, rest: name } = splitPlatformArg(match[1].trim())
    try {
      const platform = argPlatform || (await getActivePlatform())
      if (!platform) throw new Error('未找到启用的平台，请先启用或加 平台: 前缀')
      const res = await monitorApi('POST', '/api/places/toggle', { platform, place: name })
      const placesRes = await monitorApi('GET', '/api/places')
      const place = (placesRes.data?.places || []).find(p => p.name === name)
      const meta = place || {}
      if (!res.data?.enabled) {
        await bot.sendMessage(msg.chat.id,
          `⏸️ *已关闭监控*（${platform}）\n━━━━━━━━━━━━━━\n${meta.emoji || ''} ${meta.short || name}\n📍 ${name}`,
          { parse_mode: 'Markdown' })
      } else {
        await bot.sendMessage(msg.chat.id, `⚠️ 操作完成，当前状态：${res.data?.enabled ? '开启' : '关闭'}`)
      }
    } catch (e) {
      await bot.sendMessage(msg.chat.id, `❌ 操作失败：${e.message}`)
    }
  })
  
  
  bot.onText(/\/help/, async (msg) => {
    if (!isAdmin(msg)) return
    const helpText =
      `🎾 网球场监控 · 帮助\n\n` +
      `【常用】\n` +
      `/panel  控制面板（下方按钮）\n` +
      `/run  立即扫描并推送\n` +
      `/status  状态（含面板）\n` +
      `/listplace  场地开关\n` +
      `/booked  预约记录（可加条数，如 /booked 20）\n` +
      `/schedule  预约日程\n` +
      `/h2 · /h3  按连续 2h / 3h 看某场地空位（临时阈值，不改配置）\n` +
      `/stats  抢场统计\n` +
      `/pause · /resume  暂停/恢复定时扫描\n\n` +
      `【说明】\n` +
      `推送里点按钮预约；过期消息会提示刷新。\n` +
      `取消提醒只关提醒，不删预约记录。\n\n` +
      `【高级】\n` +
      `/config  查看配置\n` +
      `/set KEY 值  修改（例：/set INTERVAL 45）\n` +
      `   全局项自动写 global，其余写默认活动平台\n` +
      `   指定平台：/set edogawa:TIME_FILTER [...]\n` +
      `/log  日志（/log 100）\n` +
      `/addplace · /removeplace  增删场地（默认活动平台）\n` +
      `/enableplace · /disableplace  启用/停用场地\n` +
      `   指定平台：/addplace edogawa:场地 短名 🎾 25分`
  
    await bot.sendMessage(msg.chat.id, helpText, { reply_markup: buildPanelKeyboard() })
  })
  
  // ========================
  // Callback Query Handler
  // ========================
  // 连续时长阈值切换行：全部（按配置）/ 2h / 3h，仅快照视图提供（可拿原始格重合并）
  function buildMinRow(token, current) {
    const opt = (label, h) => ({
      text: `${Number(h) === Number(current) ? '✅ ' : ''}${label}`,
      callback_data: `viewmin_${h}_${token}`
    })
    return [opt('全部', 0), opt('2h', 2), opt('3h', 3)]
  }

  // 场地视图（菜单入口/旧按钮）的阈值切换行：回调带 platform|place，现查现合并（2026-12-05 优化 C）
  function buildMinRowPlace(platform, place, current) {
    const opt = (label, h) => ({
      text: `${Number(h) === Number(current) ? '✅ ' : ''}${label}`,
      callback_data: `viewminp_${h}|${platform}|${place}`
    })
    return [opt('全部', 0), opt('2h', 2), opt('3h', 3)]
  }

  // 渲染某场地空位：每 10 条一条消息，最后一页附阈值切换行；snapshotToken 为空时（旧按钮）不提供切换
  async function sendPlaceView(bot, chatId, { platform, place, slots, snapshotToken, min, placeSwitch }) {
    const pc = await getPlatformConfig(platform)
    const CHUNK = 10
    const minRow = snapshotToken ? buildMinRow(snapshotToken, min)
      : (placeSwitch ? buildMinRowPlace(placeSwitch.platform, placeSwitch.place, min) : null)
    if (slots.length === 0) {
      const tag = min > 0 ? `（${min}h 场次）` : ''
      await bot.sendMessage(chatId, `📍 ${place}${tag}：暂无可约的连续时段`, {
        reply_markup: { inline_keyboard: minRow ? [minRow] : [] }
      })
      return
    }
    for (let i = 0; i < slots.length; i += CHUNK) {
      const part = slots.slice(i, i + CHUNK)
      const buttons = part.map(d => [{
        text: formatSlotText(d, pc),
        callback_data: `book_${slotToken(d.ucode)}`
      }])
      if (minRow && i + CHUNK >= slots.length) buttons.push(minRow)
      const tag = min > 0 ? ` · ${min}h 场次` : ''
      const h = `📍 ${place}（${slots.length} 个${tag}）${i === 0 ? '' : `\n（第 ${i / CHUNK + 1} 页）`}`
      await bot.sendMessage(chatId, h, { reply_markup: { inline_keyboard: buttons } })
    }
  }

  // 菜单里的「连续Nh」入口：先选场地，再按 min 重合并查看（不改配置，只影响本次查看）
  async function showMinPlacePicker(bot, chatId, min) {
    try {
      const res = await monitorApi('GET', '/api/places')
      const places = filterPlacesByBot(res.data?.places || [], bot).filter(p => p.enabled)
      if (places.length === 0) {
        await bot.sendMessage(chatId, '📍 暂无可查询的场地（先开启监控）')
        return
      }
      const rows = places.map(p => ([{
        text: `${p.emoji} ${p.short}`,
        callback_data: `minplace|${min}|${p.platform}|${p.name}`
      }]))
      await bot.sendMessage(chatId,
        `⏱️ *连续 ${min}h* · 选择场地\n（临时阈值，不改配置；自动抓取仍按配置的连续时长）`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: rows }
        })
    } catch (e) {
      await bot.sendMessage(chatId, `❌ 获取场地列表失败: ${e.message}`)
    }
  }

  bot.on('callback_query', async (query) => {
    const data = query.data
    const chatId = query.message?.chat?.id || ADMIN_ID
  
    // --- Quick action buttons ---
    if (data === 'quick_run') {
      await bot.answerCallbackQuery(query.id, { text: '🚀 执行中...' })
      await quickRun(bot)
      return
    }

    if (data === 'quick_stats') {
      await bot.answerCallbackQuery(query.id, { text: '📈 获取统计' })
      await quickStats(bot, chatId)
      return
    }

    if (data === 'quick_resume') {
      await bot.answerCallbackQuery(query.id, { text: '▶️ 恢复中' })
      await quickResume(bot, chatId)
      return
    }

    if (data === 'quick_pause') {
      await bot.answerCallbackQuery(query.id, { text: '⏸️ 暂停中' })
      await quickPause(bot, chatId)
      return
    }

    if (data === 'quick_status') {
      await bot.answerCallbackQuery(query.id, { text: '已生成' })
      await quickStatus(bot, chatId)
      return
    }

    if (data === 'quick_booked') {
      await bot.answerCallbackQuery(query.id, { text: '📚 …' })
      await quickBooked(bot, chatId)
      return
    }

    if (data === 'quick_schedule') {
      await bot.answerCallbackQuery(query.id, { text: '📅 …' })
      await quickSchedule(bot, chatId)
      return
    }

    if (data === 'quick_tbear') {
      await bot.answerCallbackQuery(query.id, { text: '🎾 加载中' })
      await quickTbMatches(bot, chatId)
      return
    }

    if (data === 'quick_release_pool') {
      await bot.answerCallbackQuery(query.id, { text: '🎯 正在打开候选池' })
      await quickReleasePool(bot, chatId)
      return
    }

    if (data === 'quick_release_targets') {
      await bot.answerCallbackQuery(query.id, { text: '🎯 加载中' })
      await quickReleaseTargets(bot, chatId)
      return
    }

    if (data === 'quick_min2' || data === 'quick_min3') {
      const min = data === 'quick_min2' ? 2 : 3
      await bot.answerCallbackQuery(query.id, { text: `⏱️ ${min}h 场次` })
      await showMinPlacePicker(bot, chatId, min)
      return
    }

    if (data === 'quick_place') {
      await bot.answerCallbackQuery(query.id, { text: '📍 打开面板' })
      try {
        const res = await monitorApi('GET', '/api/places')
        const places = filterPlacesByBot(res.data?.places || [], bot)
        const rows = places.map(p => ([
          { text: `${p.enabled ? '🟢' : '⚪'} ${p.emoji} ${p.short}`, callback_data: 'noop' },
          { text: p.enabled ? '⏸️ 关闭' : '▶️ 开启',
            callback_data: `${p.enabled ? 'disable' : 'enable'}|${p.platform}|${p.name}` }
        ]))
        await bot.sendMessage(chatId, '📍 场地开关\n点右侧开启/关闭监控（立即生效）', {
          reply_markup: { inline_keyboard: rows }
        })
      } catch (e) {
        await bot.sendMessage(chatId, `❌ 获取场地列表失败: ${e.message}`)
      }
      return
    }
  
    // --- Noop ---
    if (data === 'noop') {
      await bot.answerCallbackQuery(query.id, { text: 'ℹ️ 仅展示信息' })
      return
    }

    // --- 预约记录组间分隔行（PR #47 起本视图不再产生；仅兼容历史消息） ---
    if (data === 'noop_sep') {
      await bot.answerCallbackQuery(query.id)
      return
    }

    // --- View place（推送里的"查看空位"按钮） ---
    // 新格式 viewplace_<token>：只显示本次推送的 slot；旧格式 viewplace_<platform>|<place>：显示该场地当前全部空位
    if (data.startsWith('viewplace_')) {
      const payload = data.replace('viewplace_', '')
      await bot.answerCallbackQuery(query.id, { text: '🔍 加载中...' })
      try {
        if (payload.includes('|')) {
          const parts = payload.split('|')
          const platform = parts[0]
          const place = parts.slice(1).join('|')
          const res = await monitorApi('GET', `/api/place/${encodeURIComponent(platform)}/${encodeURIComponent(place)}`)
          await sendPlaceView(bot, chatId, { platform, place, slots: res.data?.slots || [], snapshotToken: null, min: 0, placeSwitch: { platform, place } })
        } else {
          const res = await monitorApi('GET', `/api/push-snapshot/${encodeURIComponent(payload)}`)
          if (res.status === 404) {
            await bot.sendMessage(chatId, '⚠️ 该推送已过期，请等待下次推送')
            return
          }
          await sendPlaceView(bot, chatId, {
            platform: res.data?.platform || '',
            place: res.data?.place || '',
            slots: res.data?.slots || [],
            snapshotToken: payload,
            min: 0
          })
        }
      } catch (e) {
        await bot.sendMessage(chatId, `❌ 获取场地数据失败：${e.message}`)
      }
      return
    }

    // --- 切换连续时长阈值（不改配置，仅本次查看用原始格按 min 重合并） ---
    if (data.startsWith('viewmin_')) {
      const rest = data.slice('viewmin_'.length)
      const sep = rest.indexOf('_')
      const min = Number(rest.slice(0, sep)) || 0
      const token = rest.slice(sep + 1)
      await bot.answerCallbackQuery(query.id, { text: min > 0 ? `切换到 ${min}h 场次` : '显示全部' })
      try {
        const res = await monitorApi('GET', `/api/push-snapshot/${encodeURIComponent(token)}${min > 0 ? `?min=${min}` : ''}`)
        if (res.status === 404) {
          await bot.sendMessage(chatId, '⚠️ 该推送已过期，请等待下次推送')
          return
        }
        await sendPlaceView(bot, chatId, {
          platform: res.data?.platform || '',
          place: res.data?.place || '',
          slots: res.data?.slots || [],
          snapshotToken: token,
          min
        })
      } catch (e) {
        await bot.sendMessage(chatId, `❌ 获取场地数据失败：${e.message}`)
      }
      return
    }

    // --- 场地视图内切换连续时长阈值（优化 C）：现查该场地并按 min 重合并，视图内直接换档 ---
    if (data.startsWith('viewminp_')) {
      const [minStr, platform, ...placeParts] = data.slice('viewminp_'.length).split('|')
      const place = placeParts.join('|')
      const min = Number(minStr) || 0
      await bot.answerCallbackQuery(query.id, { text: min > 0 ? `切换到 ${min}h 场次` : '显示全部' })
      try {
        const res = await monitorApi('GET',
          `/api/place/${encodeURIComponent(platform)}/${encodeURIComponent(place)}${min > 0 ? `?min=${min}` : ''}`)
        await sendPlaceView(bot, chatId, {
          platform, place, slots: res.data?.slots || [], snapshotToken: null, min,
          placeSwitch: { platform, place }
        })
      } catch (e) {
        await bot.sendMessage(chatId, `❌ 获取场地数据失败：${e.message}`)
      }
      return
    }

    // --- 菜单「连续Nh」选场地后：按 min 重合并该场地空位（必须排在通用 '|' 分支之前） ---
    if (data.startsWith('minplace|')) {
      const [, minStr, platform, ...rest] = data.split('|')
      const place = rest.join('|')
      const min = Number(minStr) || 0
      await bot.answerCallbackQuery(query.id, { text: `⏱️ ${min}h 场次` })
      try {
        const res = await monitorApi('GET',
          `/api/place/${encodeURIComponent(platform)}/${encodeURIComponent(place)}?min=${min}`)
        await sendPlaceView(bot, chatId, {
          platform, place, slots: res.data?.slots || [], snapshotToken: null, min,
          placeSwitch: { platform, place }
        })
      } catch (e) {
        await bot.sendMessage(chatId, `❌ 获取场地数据失败：${e.message}`)
      }
      return
    }

    // --- Enable/Disable place toggle ---
    if (data.includes('|')) {
      const parts = data.split('|')
      const action = parts[0]
      const pname = parts[1]
      const name = parts[2]
  
      try {
        const res = await monitorApi('POST', '/api/places/toggle', { platform: pname, place: name })
        const enabled = res.data?.enabled
  
        // Refresh inline keyboard
        const placesRes = await monitorApi('GET', '/api/places')
        const places = filterPlacesByBot(placesRes.data?.places || [], bot)
        const newRows = places.map(p => ([
          { text: `${p.enabled ? '🟢' : '⚪'} ${p.emoji} ${p.short}`, callback_data: 'noop' },
          { text: p.enabled ? '⏸️ 关闭' : '▶️ 开启',
            callback_data: `${p.enabled ? 'disable' : 'enable'}|${p.platform}|${p.name}` }
        ]))
  
        await bot.editMessageReplyMarkup(
          { inline_keyboard: newRows },
          { chat_id: query.message.chat.id, message_id: query.message.message_id }
        )
  
        await bot.answerCallbackQuery(query.id, { text: enabled ? '✅ 已开启' : '⏸️ 已关闭' })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: `❌ 操作失败` })
      }
      return
    }
  
    // --- Toggle reminder (schedule) ---
    if (data.startsWith('toggle_remind_')) {
      const ucode = data.replace('toggle_remind_', '')
      try {
        // PR #57：合并行整组联动——组内全开 → 全关，否则全开（只对状态
        // 不一致的成员发切换请求）；单条（含定位不到合并组）走下方原逻辑。
        let groupEntry = null
        try {
          const sres = await bookingApi('GET', '/api/booked/schedule')
          const disp = findDisplayByToken(mergeBookedForDisplay(sres.data?.slots || []), ucode)
          if (disp && displayMembers(disp).length > 1) groupEntry = disp
        } catch (e) { /* 取不到列表就走单条原逻辑 */ }
        if (groupEntry) {
          const members = displayMembers(groupEntry)
          const target = !members.every(m => m.reminderEnabled !== false)
          let changed = 0
          for (const m of members) {
            if ((m.reminderEnabled !== false) === target) continue
            const r = await bookingApi('POST', '/api/booked/toggle-reminder', { uid: slotToken(m.ucode || m.uid) })
            if (r.data?.success) changed++
          }
          if (changed === 0) {
            await bot.answerCallbackQuery(query.id, { text: '⚠️ 未找到对应预约' })
            return
          }
          const newBell = target ? '🔔' : '🔕'
          const rows = query.message.reply_markup?.inline_keyboard || []
          const newRows = rows.map(row => row.map(btn =>
            btn.callback_data === data
              ? { ...btn, text: btn.text.replace('🔔', newBell).replace('🔕', newBell) }
              : btn
          ))
          try {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          } catch (e) {
            console.warn('[toggle_remind] 更新消息失败:', e.message)
          }
          await bot.answerCallbackQuery(query.id, { text: `${target ? '🔔 已开启提醒' : '🔕 已关闭提醒'}（合并 ${members.length} 条）` })
          return
        }
        const res = await bookingApi('POST', '/api/booked/toggle-reminder', { uid: ucode })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 未找到对应预约' })
          return
        }
        const newBell = res.data.reminderEnabled ? '🔔' : '🔕'
        const rows = query.message.reply_markup?.inline_keyboard || []
        const newRows = rows.map(row => row.map(btn =>
          btn.callback_data === data
            ? { ...btn, text: btn.text.replace('🔔', newBell).replace('🔕', newBell) }
            : btn
        ))
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id
          })
        } catch (e) {
          console.warn('[toggle_remind] 更新消息失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: newBell === '🔔' ? '🔔 已开启提醒' : '🔕 已关闭提醒' })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }
  
    // --- Try delete record (first click) ---
    // PR #47 起预约记录视图不再产生 try_del_；处理器保留，兼容历史消息上的旧按钮。
    if (data.startsWith('try_del_')) {
      const ucode = data.replace('try_del_', '')
      const rows = query.message.reply_markup?.inline_keyboard || []
      const newRows = rows.map(row => row.map(btn =>
        btn.callback_data === data
          ? { text: '🗑️ 确认删除?', callback_data: `confirm_del_${ucode}` }
          : btn
      ))
      try {
        await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        })
      } catch (e) {
        console.warn('[try_del] 更新消息失败:', e.message)
      }
      await bot.answerCallbackQuery(query.id, { text: '再点一次确认删除' })
      return
    }
  
    // --- Confirm delete record ---
    if (data.startsWith('confirm_del_')) {
      const ucode = data.replace('confirm_del_', '')
      try {
        const res = await bookingApi('DELETE', `/api/booked/${encodeURIComponent(ucode)}`)
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 未找到对应预约记录' })
          return
        }
        const rows = query.message.reply_markup?.inline_keyboard || []
        const idx = rows.findIndex(row => row.some(btn => btn.callback_data === data))
        const newRows = rows.filter((_, i) => i !== idx)
        try {
          if (newRows.length === 0) {
            await bot.editMessageText('🗑️ 预约记录已全部删除', {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          } else {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          }
        } catch (e) {
          console.warn('[confirm_del] 更新消息失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: '🗑️ 已删除' })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 删除失败' })
      }
      return
    }
  
    // --- 官网真取消（江户川/市川）：行级变身（PR #48 定版，只改键盘） ---
    // cancel_na_ 是市川旧版「无法在线取消」占位按钮（PR #47）：市川官网
    // 取消上线后，历史消息上的旧按钮一并接入同一条真取消流（token 口径
    // 相同；行级变身按原始 callback_data 匹配被点行，不受前缀影响）。
    if (data.startsWith('cancel_site_') || data.startsWith('cancel_na_')) {
      const token = data.replace(/^cancel_(site|na)_/, '')
      let answered = false
      const answer = async (opts) => {
        if (answered) return
        answered = true
        try { await bot.answerCallbackQuery(query.id, opts) } catch (e) { /* 应答失败不阻断 */ }
      }
      try {
        const res = await bookingApi('GET', '/api/booked/schedule')
        const slots = res.data?.slots || []
        let record = slots.find(s => slotToken(s.ucode || s.uid) === token)
        if (!record) {
          await answer({ text: '⚠️ 该预约已不在未来列表中（可能已开始或已取消）', show_alert: true })
          return
        }
        if (record.platform !== 'edogawa' && record.platform !== 'ichikawa') {
          await answer({ text: '⚠️ 该平台预约不支持在线取消', show_alert: true })
          return
        }
        // PR #57：合并行换成展示记录——标签/时段/Tennis Bear 判定都按合并
        // 后的整段走，底层条数随 _groupCount 带出（单条时即其自身，不变）。
        record = findDisplayByToken(mergeBookedForDisplay(slots), token) || record
        const groupCount = record._groupCount || 1
        // Tennis Bear 同场警告随变身 toast 带出（PR #48：不再变整卡，
        // 警告只进应答文案；toast 是一行短文案，放得下）。合并行同时
        // 明示将取消的官网预约条数。
        const bear = await hasBearOverlap(record)
        await answer(bear
          ? { text: groupCount > 1
              ? `⚠️ 这场有 Tennis Bear 活动，取消后活动需另行处理（合并行：将取消 ${groupCount} 条官网预约）`
              : '⚠️ 这场有 Tennis Bear 活动，取消后活动需另行处理' }
          : groupCount > 1
            ? { text: `🚫 合并行：将取消 ${groupCount} 条官网预约，请选择「确认取消」或「返回」` }
            : { text: '🚫 请选择「确认取消」或「返回」' })
        // 行级变身：只改键盘——被点那一行在原位置换成
        // [✅ 确认取消][↩️ 返回]，正文与其它行纹丝不动。
        const rows = query.message?.reply_markup?.inline_keyboard || []
        const newRows = replaceKeyboardRow(rows, data, confirmCancelRow(token))
        let transformed = false
        if (newRows && query.message?.message_id) {
          try {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: chatId,
              message_id: query.message.message_id
            })
            transformed = true
          } catch (e) {
            console.warn('[cancel_site] 行级变身失败，回退新消息确认卡:', e.message)
          }
        }
        // 键盘对不上/编辑失败才回退旧行为——另发一条新消息确认卡
        // （PR #39/#46 兜底路径，保留兼容）。
        if (!transformed) await sendCancelConfirmCard(bot, chatId, record)
      } catch (e) {
        if (!answered) {
          await answer({ text: `❌ 加载取消确认失败：${e.message}`.slice(0, 200), show_alert: true })
        } else {
          await bot.sendMessage(chatId, `❌ 加载取消确认失败: ${e.message}`)
        }
      }
      return
    }

    // --- 行级确认：返回（PR #48，只恢复被点那一行，其它行不动） ---
    if (data.startsWith('cancel_rowback_')) {
      const token = data.replace('cancel_rowback_', '')
      await bot.answerCallbackQuery(query.id, { text: '已返回，未取消' })
      const rows = query.message?.reply_markup?.inline_keyboard || []
      let restored = false
      try {
        const res = await bookingApi('GET', '/api/booked/schedule')
        const slots = res.data?.slots || []
        let record = slots.find(s => slotToken(s.ucode || s.uid) === token)
        if (record) {
          // PR #57：恢复的是展示行——合并行恢复成合并行（单条即其自身）
          record = findDisplayByToken(mergeBookedForDisplay(slots), token) || record
          const pc = await getPlatformConfig(record.platform)
          const newRows = replaceKeyboardRow(rows, `cancel_go_${token}`, [buildRecordRowButton(record, pc)])
          if (newRows) {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: chatId,
              message_id: query.message.message_id
            })
            restored = true
          }
        }
      } catch (e) {
        console.warn('[cancel_rowback] 恢复行失败:', e.message)
      }
      if (!restored) {
        // 行恢复不了（记录已不在/键盘对不上）：整表按当前数据重渲染兜底
        try { await renderFutureBookedInPlace(bot, chatId, query.message.message_id) } catch (e) { /* 作罢 */ }
      }
      return
    }

    // --- 取消中惰性按钮（PR #48）：点中只回一句正在取消 ---
    if (data.startsWith('cancel_busy_')) {
      await bot.answerCallbackQuery(query.id, { text: '⏳ 正在取消中，请稍候' })
      return
    }

    // --- 取消确认卡：返回（不执行任何取消） ---
    if (data === 'cancel_back') {
      await bot.answerCallbackQuery(query.id, { text: '已返回，未取消' })
      const key = `${chatId}:${query.message?.message_id}`
      if (inplaceCancelCards.has(key)) {
        // 原地卡：把消息编辑回预约记录列表（按当前数据重渲染）
        inplaceCancelCards.delete(key)
        try {
          await renderFutureBookedInPlace(bot, chatId, query.message.message_id)
        } catch (e) {
          console.warn('[cancel_back] 原地恢复列表失败，回退删卡+新发列表:', e.message)
          try { await bot.deleteMessage(chatId, query.message.message_id) } catch (e2) { /* 删不掉就算了 */ }
          try { await sendFutureBooked(bot, chatId) } catch (e2) { /* 列表也发不出就作罢 */ }
        }
        return
      }
      // 兜底新消息卡：沿用旧行为（删卡）
      try { await bot.deleteMessage(chatId, query.message.message_id) } catch (e) { /* 删不掉就算了 */ }
      return
    }

    // --- 官网真取消：确认执行（只有这条回调会真提交取消） ---
    if (data.startsWith('cancel_go_')) {
      const token = data.replace('cancel_go_', '')
      // 同一条正在执行中：重复点击只回一句提示，绝不重复提交
      if (cancelInFlight.has(token)) {
        await bot.answerCallbackQuery(query.id, { text: '⏳ 正在取消中，请稍候' })
        return
      }
      cancelInFlight.add(token)
      const msgId = query.message?.message_id
      const cardKey = `${chatId}:${msgId}`
      const inPlace = inplaceCancelCards.has(cardKey)
      // PR #48 行级上下文：消息是预约记录列表（除确认行外还有
      // cancel_site_/cancel_na_ 行按钮）且不在整卡登记里 → 全程只动
      // 被点那一行；整卡卡片（历史消息兼容）继续走下面的旧收尾。
      const listRows = query.message?.reply_markup?.inline_keyboard || []
      const rowContext = !inPlace && isRecordsListRows(listRows)
      let busyRows = null
      try {
        // 即时反馈（PR #46）：先 toast，再改成处理中状态——行级上下文
        // 只把确认行换成「⏳ 取消中…」惰性行（PR #48），整卡上下文沿用
        // 整卡改文案（PR #46）。取消要跑数秒，期间不再空白。
        await bot.answerCallbackQuery(query.id, { text: '⏳ 正在向官网取消…' })
        // 场次短标签（处理中/结果文案用）；取不到不阻断取消本身。
        // PR #57：标签按展示合并口径（合并行用合并标签）；同时取到合并
        // 组成员集合，执行段据此逐条取消。
        let label = ''
        let groupMembers = null
        try {
          const sres = await bookingApi('GET', '/api/booked/schedule')
          const display = findDisplayByToken(mergeBookedForDisplay(sres.data?.slots || []), token)
          if (display) {
            label = shortRecordTag(display)
            const members = displayMembers(display)
            if (members.length > 1) groupMembers = members
          }
        } catch (e) { /* 标签缺失不阻断 */ }
        const labelText = label ? `：${label}` : ''
        if (rowContext) {
          busyRows = replaceKeyboardRow(listRows, `cancel_go_${token}`, busyCancelRow(token))
          if (busyRows) {
            try {
              await bot.editMessageReplyMarkup({ inline_keyboard: busyRows }, {
                chat_id: chatId,
                message_id: msgId
              })
            } catch (e) { /* 处理中行编辑失败不阻断，继续执行取消 */ }
          }
        } else {
          try {
            await bot.editMessageText(`⏳ 正在取消${labelText}…`, {
              chat_id: chatId,
              message_id: msgId
            })
          } catch (e) { /* 处理中状态编辑失败不阻断，继续执行取消 */ }
        }
        // 执行取消：单条走原单次提交；合并组逐条提交 + 列表对账
        // （executeGroupCancel），结果分全成功/全失败/部分成功三类。
        let ok = false
        let msg = ''
        let partial = null
        if (groupMembers) {
          const outcome = await executeGroupCancel(groupMembers)
          ok = outcome.kind === 'success'
          msg = outcome.msg
          if (outcome.kind === 'partial') partial = outcome
        } else {
          const res = await bookingApi('POST', '/api/booked/cancel', { uid: token })
          ok = !!res.data?.success
          msg = res.data?.message || (ok ? '已取消' : '取消失败')
        }
        if (partial) {
          // 部分成功（PR #57，仅合并组）：alert 说明哪条没取消及原因
          // （二次应答尽力而为）；行内只保留未取消的展示行并按真实
          // 时间段呈现，正文计数/说明按当前数据刷新——绝不整行假删。
          try { await bot.answerCallbackQuery(query.id, { text: `⚠️ ${partial.notice}`.slice(0, 200), show_alert: true }) } catch (e) { /* 二次应答被拒则忽略 */ }
          if (rowContext) {
            let surgical = null
            try {
              const remRows = []
              for (const d of partial.remainingDisplays) {
                const pc = await getPlatformConfig(d.platform)
                remRows.push([buildRecordRowButton(d, pc)])
              }
              if (remRows.length > 0) {
                const baseRows = busyRows || listRows
                surgical = replaceKeyboardRowWithRows(baseRows, `cancel_busy_${token}`, remRows) ||
                  replaceKeyboardRowWithRows(baseRows, `cancel_go_${token}`, remRows)
              }
            } catch (e) { /* 剩余行构建失败则走整表重渲染兜底 */ }
            let done = false
            if (surgical) {
              try {
                const view = await buildFutureBookedView(Infinity, `⚠️ ${partial.notice}`)
                if (view) {
                  await bot.editMessageText(view.text, {
                    chat_id: chatId,
                    message_id: msgId,
                    reply_markup: { inline_keyboard: surgical }
                  })
                  done = true
                }
              } catch (e) { /* 退回整表重渲染 */ }
            }
            if (!done) {
              try { await renderFutureBookedInPlace(bot, chatId, msgId, `⚠️ ${partial.notice}`) } catch (e) { /* 作罢，alert 已尽力 */ }
            }
          } else if (inPlace) {
            inplaceCancelCards.delete(cardKey)
            try {
              await renderFutureBookedInPlace(bot, chatId, msgId, `⚠️ ${partial.notice}`)
            } catch (e) {
              await sendFutureBooked(bot, chatId)
            }
          } else {
            const newText = `⚠️ *部分取消*\n━━━━━━━━━━━━━━\n${partial.notice}`
            try {
              await bot.editMessageText(newText, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
              })
            } catch (e) {
              await bot.sendMessage(chatId, newText, { parse_mode: 'Markdown' })
            }
          }
        } else if (ok) {
          inplaceCancelCards.delete(cardKey)
          // 完成 toast 尽力而为（同一 query 的二次应答可能被 Telegram
          // 拒绝，失败无妨——行级删行/整卡结果行才是必达反馈）
          try { await bot.answerCallbackQuery(query.id, { text: `✅ 已取消${labelText}` }) } catch (e) { /* 二次应答被拒则忽略 */ }
          if (rowContext) {
            // 成功（PR #48 定版）：把该行从键盘删掉（其余行上移），并
            // 按当前数据刷新正文标题计数；正文其余内容不动版式。
            const baseRows = busyRows || listRows
            const finalRows = removeKeyboardRow(baseRows, `cancel_busy_${token}`) ||
              removeKeyboardRow(baseRows, `cancel_go_${token}`) || baseRows
            let refreshed = false
            try {
              const view = await buildFutureBookedView(Infinity)
              if (view) {
                await bot.editMessageText(view.text, {
                  chat_id: chatId,
                  message_id: msgId,
                  reply_markup: { inline_keyboard: finalRows }
                })
              } else {
                await bot.editMessageText(`✅ 已取消${labelText}\n📚 暂无未来预约记录`, {
                  chat_id: chatId,
                  message_id: msgId
                })
              }
              refreshed = true
            } catch (e) { /* 计数刷新失败则只删行兜底 */ }
            if (!refreshed) {
              try {
                await bot.editMessageReplyMarkup({ inline_keyboard: finalRows }, {
                  chat_id: chatId,
                  message_id: msgId
                })
              } catch (e) { /* 删行也失败就作罢，toast 已达 */ }
            }
          } else if (inPlace) {
            // 原地卡：编辑回刷新后的列表（该条已消失），结果写在说明区首行
            try {
              await renderFutureBookedInPlace(bot, chatId, msgId, `✅ 已取消${labelText}`)
            } catch (e) {
              await sendFutureBooked(bot, chatId)
            }
          } else {
            const newText = `🚫 *已取消预约*\n━━━━━━━━━━━━━━\n${msg}`
            try {
              await bot.editMessageText(newText, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
              })
            } catch (e) {
              await bot.sendMessage(chatId, newText, { parse_mode: 'Markdown' })
            }
          }
        } else {
          // 失败：show_alert 是 Telegram 唯一的真弹窗，用在最该被看见的
          // 失败上（同样尽力而为，二次应答被拒时列表里的结果行必达）
          try { await bot.answerCallbackQuery(query.id, { text: `❌ 取消未成功：${msg}`.slice(0, 200), show_alert: true }) } catch (e) { /* 二次应答被拒则忽略 */ }
          if (rowContext) {
            // 失败（PR #48）：被点行恢复成原预订按钮，其余行不动
            await restoreCancelRow(bot, chatId, msgId, busyRows || listRows, token)
          } else if (inPlace) {
            inplaceCancelCards.delete(cardKey)
            try {
              await renderFutureBookedInPlace(bot, chatId, msgId, `❌ 取消未成功：${msg}`)
            } catch (e) {
              await sendFutureBooked(bot, chatId)
            }
          } else {
            const newText = `❌ *取消未成功*\n━━━━━━━━━━━━━━\n${msg}`
            try {
              await bot.editMessageText(newText, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'Markdown'
              })
            } catch (e) {
              await bot.sendMessage(chatId, newText, { parse_mode: 'Markdown' })
            }
          }
        }
      } catch (e) {
        try { await bot.answerCallbackQuery(query.id, { text: `❌ 取消请求失败：${e.message}`.slice(0, 200), show_alert: true }) } catch (e2) { /* 二次应答被拒则忽略 */ }
        if (rowContext) {
          // 异常（PR #48）：同失败处理——恢复被点行，其余行不动
          await restoreCancelRow(bot, chatId, msgId, busyRows || listRows, token)
        } else if (inPlace) {
          inplaceCancelCards.delete(cardKey)
          try {
            await renderFutureBookedInPlace(bot, chatId, msgId, `❌ 取消请求失败：${e.message}`)
          } catch (e2) { /* 列表也恢复不了就作罢，alert 已尽力 */ }
        } else {
          await bot.sendMessage(chatId, `❌ 取消请求失败: ${e.message}`)
        }
      } finally {
        cancelInFlight.delete(token)
      }
      return
    }

    // --- Disable reminder ---
    if (data.startsWith('del_booked_')) {
      const key = data.replace('del_booked_', '')
      try {
        // PR #57：合并行关提醒整组联动——组内每条底层记录逐个关；
        // 单条（含定位不到合并组）走下方原逻辑。
        let groupEntry = null
        try {
          const sres = await bookingApi('GET', '/api/booked/schedule')
          const disp = findDisplayByToken(mergeBookedForDisplay(sres.data?.slots || []), key)
          if (disp && displayMembers(disp).length > 1) groupEntry = disp
        } catch (e) { /* 取不到列表就走单条原逻辑 */ }
        if (groupEntry) {
          const members = displayMembers(groupEntry)
          let doneCount = 0
          for (const m of members) {
            const r = await bookingApi('POST', '/api/booked/disable-reminder', { uid: slotToken(m.ucode || m.uid) })
            if (r.data?.success) doneCount++
          }
          if (doneCount === 0) {
            await bot.answerCallbackQuery(query.id, { text: '⚠️ 未找到对应预约记录' })
            return
          }
          const targetCb = `del_booked_${key}`
          const rows = query.message.reply_markup?.inline_keyboard || []
          const newRows = rows.filter(row => !row.some(btn => btn.callback_data === targetCb))
          try {
            if (newRows.length === 0) {
              await bot.editMessageText('🔕 本组预约提醒已全部关闭', {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id
              })
            } else {
              await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id
              })
            }
          } catch (e) {
            console.warn('[del_booked] 更新消息失败:', e.message)
          }
          for (const m of members) pruneReminderIndexForUcode(m.ucode)
          await bot.answerCallbackQuery(query.id, { text: `🔕 已关闭该组提醒（${members.length} 条）` })
          return
        }
        const res = await bookingApi('POST', '/api/booked/disable-reminder', { uid: key })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 未找到对应预约记录' })
          return
        }
        const realUcode = res.data?.ucode || key
        const targetCb = `del_booked_${key}`
        const rows = query.message.reply_markup?.inline_keyboard || []
        const newRows = rows.filter(row => !row.some(btn => btn.callback_data === targetCb))
        try {
          if (newRows.length === 0) {
            await bot.editMessageText('🔕 本组预约提醒已全部关闭', {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          } else {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          }
        } catch (e) {
          console.warn('[del_booked] 更新消息失败:', e.message)
        }
        pruneReminderIndexForUcode(realUcode)
        await bot.answerCallbackQuery(query.id, { text: '🔕 已关闭该条提醒' })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }
  
    // --- Toggle persistent push (weekend/holiday slot bell) ---
    // 铃铛按钮只出现在 monitor 推送的持续推送覆盖空位行里（周末/祝日 + 平日 19 点）；monitor 本身不 polling，
    // 所以回调先到这里，再由这里 POST 给 monitor 开关持续推送，并把本条消息的铃铛改成新状态。
    if (data.startsWith('bell_')) {
      const token = data.replace('bell_', '')
      try {
        const res = await monitorApi('POST', '/api/persistent/toggle', { id: token })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: res.data?.message === '空位已过期' ? '⚠️ 该空位已过期' : '⚠️ 仅周末/祝日及平日 19 点空位支持持续推送' })
          return
        }
        const enabled = res.data.enabled
        const newBell = enabled ? '🔔' : '🔕'
        const rows = query.message.reply_markup?.inline_keyboard || []
        const newRows = rows.map(row => row.map(btn =>
          btn.callback_data === data ? { ...btn, text: newBell } : btn
        ))
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id
          })
        } catch (e) {
          console.warn('[bell] 更新消息失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: enabled ? '🔔 持续推送已开启' : '🔕 持续推送已关闭' })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- 一键开关「这一批」推送（单轮推送 >5 个空位时由 monitor 附带；只影响这批空位） ---
    if (data.startsWith('push_toggle_')) {
      const batchId = data.replace('push_toggle_', '')
      try {
        const res = await monitorApi('POST', '/api/push/toggle-batch', { id: batchId })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 这批空位已过期' })
          return
        }
        const enabled = res.data.enabled
        const newText = enabled ? '🔕 关闭这批推送' : '🔔 开启这批推送'
        const rows = query.message.reply_markup?.inline_keyboard || []
        const newRows = rows.map(row => row.map(btn =>
          btn.callback_data === data ? { ...btn, text: newText } : btn
        ))
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id
          })
        } catch (e) {
          console.warn('[push_toggle] 更新按钮失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: enabled ? `🔔 这批推送已开启（${res.data.count} 个空位）` : `🔕 这批推送已关闭（${res.data.count} 个空位）` })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- 放号指定抢单：清空指定（PR #49 行内确认；monitor 池子汇总消息上的按钮） ---
    // 首击 rtg_clear 只把按钮行原地换成 [✅ 确认清空][↩️ 返回]，不执行清空；
    // rtg_clear_go 是唯一执行点（原清空接口 + 全部移入存档，语义不变）；
    // rtg_clear_back 只恢复该行。三者都必须排在通用 rtg_ 切换分支之前拦截。
    if (data === 'rtg_clear') {
      const rows = query.message?.reply_markup?.inline_keyboard || []
      const newRows = replaceKeyboardRow(rows, 'rtg_clear', confirmClearRow())
      let transformed = false
      if (newRows && query.message?.message_id) {
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: chatId,
            message_id: query.message.message_id
          })
          transformed = true
        } catch (e) {
          console.warn('[rtg_clear] 行内确认变身失败:', e.message)
        }
      }
      await bot.answerCallbackQuery(query.id, transformed
        ? { text: '🗑️ 再点「确认清空」才会清空全部指定' }
        : { text: '⚠️ 按钮已过期，请重新打开候选池', show_alert: true })
      return
    }

    if (data === 'rtg_clear_back') {
      const rows = query.message?.reply_markup?.inline_keyboard || []
      const newRows = replaceKeyboardRow(rows, 'rtg_clear_go', clearTargetsRow())
      if (newRows && query.message?.message_id) {
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: chatId,
            message_id: query.message.message_id
          })
        } catch (e) {
          console.warn('[rtg_clear] 恢复清空按钮失败:', e.message)
        }
      }
      await bot.answerCallbackQuery(query.id, { text: '已返回，未清空' })
      return
    }

    if (data === 'rtg_clear_go') {
      const flightKey = `${chatId}:${query.message?.message_id}`
      if (rtgClearInFlight.has(flightKey)) {
        await bot.answerCallbackQuery(query.id, { text: '⏳ 正在清空中，请稍候' })
        return
      }
      rtgClearInFlight.add(flightKey)
      try {
        const res = await monitorApi('POST', '/api/release/targets/clear')
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '❌ 清空失败' })
          return
        }
        try {
          await bot.editMessageText(`🎯 已指定 0 个（已清空 ${res.data.cleared} 个，移入存档）`, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            reply_markup: { inline_keyboard: [clearTargetsRow()] }
          })
        } catch (e) {
          console.warn('[rtg_clear] 更新消息失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: `🗑️ 已清空指定（${res.data.cleared} 条已存档）` })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      } finally {
        rtgClearInFlight.delete(flightKey)
      }
      return
    }

    // --- 放号指定抢单：名单视图单条移除（PR #50）---
    // 点即摘除（无确认）：走 monitor 单条移除接口（移入存档，原因：手动移除，
    // 与池子 🎯 切换同一移除语义，但不是切换——不在名单里只提示不反向添加）。
    // 摘后重新拉取名单并原地刷新本条消息（条目消失、计数更新）。
    // 必须排在通用 rtg_ 切换分支之前拦截（rtg_rm_ 也以 rtg_ 开头）。
    if (data.startsWith('rtg_rm_')) {
      const token = data.replace('rtg_rm_', '')
      try {
        const res = await monitorApi('POST', '/api/release/targets/remove', { id: token })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 该条已不在名单里', show_alert: true })
        } else {
          await bot.answerCallbackQuery(query.id, { text: `✖ 已移除指定（剩余 ${res.data.count} 个）` })
        }
        try {
          const view = await buildReleaseTargetsView(await fetchReleaseTargetsData())
          await bot.editMessageText(view.text, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: view.keyboard }
          })
        } catch (e) {
          console.warn('[rtg_rm] 刷新名单视图失败:', e.message)
        }
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- 放号指定抢单：🎯 切换指定（monitor 候选池消息上的按钮；monitor 不 polling，回调先到这里再转发 monitor） ---
    if (data.startsWith('rtg_')) {
      const token = data.replace('rtg_', '')
      try {
        const res = await monitorApi('POST', '/api/release/targets/toggle', { id: token })
        if (!res.data?.success) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 池子已更新，请发 /pool 重新打开' })
          return
        }
        const designated = res.data.designated
        const rows = query.message.reply_markup?.inline_keyboard || []
        const newRows = rows.map(row => row.map(btn => {
          if (btn.callback_data !== data) return btn
          const text = designated
            ? (btn.text.includes('🎯✓') ? btn.text : btn.text.replace('🎯', '🎯✓'))
            : btn.text.replace('🎯✓', '🎯')
          return { ...btn, text }
        }))
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id
          })
        } catch (e) {
          console.warn('[rtg] 更新按钮失败:', e.message)
        }
        await bot.answerCallbackQuery(query.id, { text: designated ? `🎯 已指定（共 ${res.data.count} 个）` : `已取消指定（共 ${res.data.count} 个）` })
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- Book slot ---
    if (data.startsWith('book_')) {
      const ucode = data.replace('book_', '')

      try {
        const slotRes = await monitorApi('GET', `/api/slot/${encodeURIComponent(ucode)}`)
        if (!slotRes.data?.success || !slotRes.data?.slot) {
          await bot.answerCallbackQuery(query.id, { text: '⚠️ 数据已过期，请重新获取' })
          return
        }
        const raw = slotRes.data.slot
        const hours = slotHours(raw)
        const startDate = parseSlotStartDateTimeSafe(raw)
        // 距开始 DOUBLE_CONFIRM_DAYS 天内的时段需要二次确认（平台 > 全局 > 默认 7，设 0 关闭）
        const globalCfg = await getGlobalConfig()
        const pc = await getPlatformConfig(raw.platform)
        const confirmDays = Number({ ...globalCfg, ...pc }.DOUBLE_CONFIRM_DAYS)
        const confirmMs = Number.isFinite(confirmDays) && confirmDays > 0 ? confirmDays * 24 * 3600 * 1000 : 0
        const soon = confirmMs > 0 && !!(startDate && startDate.getTime() > Date.now() && startDate.getTime() - Date.now() <= confirmMs)
        if (hours > 2 || soon) {
          // 时段多于 2h 或 N 天内 → 行内二次确认（不弹窗，替换原按钮）
          const reason = hours > 2 ? `该时段 ${hoursLabel(hours)}` : `${confirmDays}天内时段`
          const rows = query.message.reply_markup?.inline_keyboard || []
          const newRows = rows.map(row => {
            if (!row.some(btn => btn.callback_data === data)) return row
            return [
              { text: `✅ 确认预约${hours > 2 ? ` ${hoursLabel(hours)}` : ''}`, callback_data: `confirm_book_${ucode}` },
              { text: '❌ 取消', callback_data: `cancel_book_${ucode}` }
            ]
          })
          try {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          } catch (e) {
            console.warn('[book] 更新确认按钮失败:', e.message)
          }
          await bot.answerCallbackQuery(query.id, { text: `🕐 ${reason}，请确认是否预约` })
          return
        }
        await bot.answerCallbackQuery(query.id, { text: '🚀 开始预约...' })
        const progress = await bot.sendMessage(chatId, '🚀 开始预约，正在预约中...')
        await doBook(bot, chatId, ucode, progress.message_id)
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- Confirm booking (>2h / DOUBLE_CONFIRM_DAYS 天内 二次确认) ---
    if (data.startsWith('confirm_book_')) {
      const ucode = data.replace('confirm_book_', '')
      try {
        await bot.answerCallbackQuery(query.id, { text: '🚀 开始预约...' })
        const progress = await bot.sendMessage(chatId, '🚀 开始预约，正在预约中...')
        await doBook(bot, chatId, ucode, progress.message_id)
      } catch (e) {
        await bot.answerCallbackQuery(query.id, { text: '❌ 操作失败' })
      }
      return
    }

    // --- Cancel booking (>2h / 7天内 二次确认取消) ---
    if (data.startsWith('cancel_book_')) {
      const ucode = data.replace('cancel_book_', '')
      try {
        const slotRes = await monitorApi('GET', `/api/slot/${encodeURIComponent(ucode)}`)
        if (slotRes.data?.success && slotRes.data?.slot) {
          const pc = await getPlatformConfig(slotRes.data.slot.platform)
          const restore = [{ text: formatSlotText(slotRes.data.slot, pc), callback_data: `book_${ucode}` }]
          const rows = query.message.reply_markup?.inline_keyboard || []
          const newRows = rows.map(row =>
            row.some(b => b.callback_data === `confirm_book_${ucode}` || b.callback_data === `cancel_book_${ucode}`)
              ? restore
              : row
          )
          try {
            await bot.editMessageReplyMarkup({ inline_keyboard: newRows }, {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id
            })
          } catch (e) {
            console.warn('[cancel_book] 恢复按钮失败:', e.message)
          }
        }
      } catch (e) {
        console.warn('[cancel_book] 恢复按钮失败:', e.message)
      }
      await bot.answerCallbackQuery(query.id, { text: '已取消' })
      return
    }

    await bot.answerCallbackQuery(query.id, { text: '⚠️ 无效操作' })
  })
}

// ========================
// 启动
// ========================
async function start() {
  for (const b of bots) registerHandlers(b)
  console.log(`[telegram-bot] 启动成功，开始 polling（${bots.length} 个 bot）`)

  // 定时提醒（用户 2026-12-06 定：启动不再补发已预约汇总——lastBookedReminderAt
  // 初始化为启动时刻，首发等满一个间隔；周期汇总本身保留）
  lastBookedReminderAt = Date.now()
  setInterval(pushBookedReminderBySchedule, 60 * 1000)
  setInterval(pushUpcomingReminder, 60 * 1000)
}

start().catch(e => console.error('启动失败:', e))
