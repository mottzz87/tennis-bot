/**
 * TennisBear 扫描服务（tennis_tb，跑在监控机 wanzi21，与 telegram-bot 同机走 localhost）
 * （曾计划放预订机，但新开 6510 端口云端未放行；已预约数据由 scan.js 经
 *   booking-service 日程接口获取，本机文件存在时优先读文件。）
 *
 * 静默扫描：每 30 分钟扫一轮（间隔可调），只保存当前符合活动，不主动推送；
 * 用户在 Telegram 控制面板点「🎾 活动列表」时，telegram-bot 调本服务接口取列表。
 * 例外（用户 2026-12-05 定）：超低价场次（折 2h ≤350 円，如 300 円/2h、500 円/3h）
 * 首次出现时主动推送一条文字版到 Telegram；已推记录存 tb-pushed.json，不重复推。
 *
 * 接口（端口 6510，TB_PORT 可覆盖）：
 *   GET  /api/tb/status             → { ok, intervalMinutes, lastRunAt, lastResult, nextRunAt, matches }
 *   GET  /api/tb/matches            → 上一轮符合活动（含主催名 organizer）
 *   POST /api/tb/config {intervalMinutes} → 改间隔（5–240），落盘立即生效
 *   POST /api/tb/run                → 立即扫一轮（异步）
 *
 * 扫描逻辑在同目录 scan.js（CLI 输出 JSON）。符合列表持久化到 matches.json，重启不丢。
 * 启动时顺手清掉旧独立版（~/tb-scan + crontab tbpush 行）的定时行，避免旧推送继续跑。
 */
'use strict'
const http = require('http')
const { execFile, exec } = require('child_process')
const fs = require('fs')
const path = require('path')

const DIR = __dirname
const CONFIG = path.join(DIR, 'tb-config.json')
const MATCHES_FILE = path.join(DIR, 'tb-matches.json')
const PORT = Number(process.env.TB_PORT || 6510)

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
    if (c.intervalMinutes >= 5 && c.intervalMinutes <= 240) return c
  } catch { /* 默认 */ }
  return { intervalMinutes: 30 }
}
let config = loadConfig()
function saveConfig() { fs.writeFileSync(CONFIG, JSON.stringify(config, null, 1)) }

let lastRunAt = null
let lastResult = '尚未运行'
let lastMatches = []
try { lastMatches = JSON.parse(fs.readFileSync(MATCHES_FILE, 'utf8')) || [] } catch { /* 首次 */ }
let running = false
let timer = null
let nextRunAt = null

// ===== 超低价主动推送（用户 2026-12-05 定）：折 2h ≤350 円 的新场次推一条 =====
const PUSHED_FILE = path.join(DIR, 'tb-pushed.json')
const CHEAP_PER2H = 350
let pushedIds = new Set()
try { pushedIds = new Set(JSON.parse(fs.readFileSync(PUSHED_FILE, 'utf8')) || []) } catch { /* 首次 */ }
try { require('@tennis-bot/config/loadEnv')() } catch { /* env 加载失败则不推送 */ }

function tgCreds() {
  const pick = (names, suffix) => {
    for (const n of names) if (process.env[n]) return process.env[n]
    const k = Object.keys(process.env).find(k => k.endsWith(suffix) && process.env[k])
    return k ? process.env[k] : null
  }
  const token = pick(['BOT_TOKEN', 'ICHIKAWA_BOT_TOKEN'], '_BOT_TOKEN')
  const chat = pick(['CHAT_ID', 'ICHIKAWA_CHAT_ID'], '_CHAT_ID')
  return token && chat ? { token, chat } : null
}

const TB_SHORT_PLACE = {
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
function tbShortPlace(name) {
  if (TB_SHORT_PLACE[name]) return TB_SHORT_PLACE[name]
  return String(name || '').replace(/テニスコート$/, '').replace(/公園$/, '')
}
function formatCheapPush(m) {
  const head = [m.organizer, (m.keywords || []).join('・'), m.surface].filter(Boolean).join('｜') || m.title
  const d = new Date(m.start); const e = new Date(m.end)
  const wd = '日月火水木金土'[d.getDay()]
  const p = (x) => `${String(x.getHours()).padStart(2, '0')}${x.getMinutes() ? ':' + String(x.getMinutes()).padStart(2, '0') : ''}`
  const info = `${tbShortPlace(m.place)} ${d.getMonth() + 1}.${d.getDate()}（${wd}${m.holiday ? '祝' : ''}）${p(d)}-${p(e)}・${m.seats}・${m.hours}h・${m.price}円`
  return `💰 低价新场次\n${head}\n${info}\n${m.url}`
}

async function pushCheap(matches) {
  const now = Date.now()
  const alive = new Set(matches.map(m => m.id))
  let changed = false
  for (const id of [...pushedIds]) if (!alive.has(id)) { pushedIds.delete(id); changed = true }
  const fresh = matches.filter(m => m.per2h <= CHEAP_PER2H && new Date(m.start).getTime() > now && !pushedIds.has(m.id))
  if (fresh.length) {
    const creds = tgCreds()
    for (const m of fresh) {
      pushedIds.add(m.id); changed = true
      if (!creds) { console.log('[tb] 低价推送跳过：未找到 BOT_TOKEN/CHAT_ID'); continue }
      try {
        const r = await fetch(`https://api.telegram.org/bot${creds.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: creds.chat, text: formatCheapPush(m), disable_web_page_preview: true }),
          signal: AbortSignal.timeout(15000)
        })
        const j = await r.json().catch(() => null)
        console.log(`[tb] 低价推送 ${m.id} ${j && j.ok ? '成功' : '失败 ' + (j && j.description || r.status)}`)
      } catch (e) { console.log(`[tb] 低价推送 ${m.id} 异常：${e.message}`) }
    }
  }
  if (changed) { try { fs.writeFileSync(PUSHED_FILE, JSON.stringify([...pushedIds])) } catch { /* 落盘失败下轮重试 */ } }
}

function runScan(reason) {
  if (running) return false
  running = true
  execFile('node', [path.join(DIR, 'scan.js'), '--json'], { maxBuffer: 16 * 1024 * 1024, timeout: 240000 }, (err, stdout) => {
    running = false
    lastRunAt = new Date().toISOString()
    try {
      if (err) throw new Error(err.message)
      const { matches } = JSON.parse(stdout.toString())
      matches.sort((a, b) => a.start.localeCompare(b.start))
      lastMatches = matches
      fs.writeFileSync(MATCHES_FILE, JSON.stringify(matches, null, 1))
      lastResult = `完成：当前符合 ${matches.length} 场`
      pushCheap(matches).catch(() => {})
    } catch (e) {
      lastResult = '运行失败：' + e.message
    }
    console.log(`[tb] ${lastRunAt} ${lastResult}（触发：${reason}）`)
    schedule()
  })
  return true
}

function schedule() {
  if (timer) clearTimeout(timer)
  const ms = config.intervalMinutes * 60 * 1000
  nextRunAt = new Date(Date.now() + ms).toISOString()
  timer = setTimeout(() => runScan('定时'), ms)
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }
  const url = new URL(req.url, 'http://localhost')
  if (req.method === 'GET' && url.pathname === '/api/tb/status') {
    return send(200, { ok: true, intervalMinutes: config.intervalMinutes, lastRunAt, lastResult, nextRunAt, matches: lastMatches.length, running })
  }
  if (req.method === 'GET' && url.pathname === '/api/tb/matches') {
    return send(200, { ok: true, matches: lastMatches })
  }
  if (req.method === 'POST' && url.pathname === '/api/tb/run') {
    return send(200, { ok: runScan('手动'), message: '已触发（或正在运行）' })
  }
  if (req.method === 'POST' && url.pathname === '/api/tb/config') {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}')
        const v = Number(j.intervalMinutes)
        if (!(v >= 5 && v <= 240)) return send(400, { ok: false, message: 'intervalMinutes 须在 5–240 之间' })
        config.intervalMinutes = v
        saveConfig()
        schedule()
        return send(200, { ok: true, intervalMinutes: v, nextRunAt })
      } catch (e) {
        return send(400, { ok: false, message: e.message })
      }
    })
    return
  }
  return send(404, { ok: false, message: 'Not found' })
})

server.listen(PORT, () => {
  console.log(`[tb] TennisBear 扫描服务启动于 :${PORT}，间隔 ${config.intervalMinutes} 分钟（静默；超低价场次例外推送）`)
  // 一次性迁移：清掉旧独立版的 crontab 推送行（幂等，失败无妨）
  exec('(crontab -l 2>/dev/null | grep -v tbpush) | crontab -', (e) => {
    console.log('[tb] 旧版 tbpush 定时行清理' + (e ? `失败：${e.message}` : '完成'))
  })
  runScan('启动')
})
