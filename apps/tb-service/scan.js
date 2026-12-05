/**
* TennisBear 场地活动扫描筛选（v1）
*
* 数据源：tennisbear.net 公开网页的 SSR 内嵌状态（无需登录）：
* 场地页 /place/<code>/events → state.feature.place.placeEventList...eventList
* 详情页 /event/<id>/info → state.feature.event.eventDetail.EventDetail.event
* （价格 priceOverview 只在详情页有）
*
* 筛选口径（2026-12-05 用户指定，括号内为实现时的解释，可调）：
* - 区域：用户在 App 里勾选的 15 个场（下方 PLACES，代码为实测扒到的场地代码）
* - 等级：活动等级区间必须整体落在 4–6 之内（min≥4 且 max≤6；用户 2026-12-05 定。区间即 App 显示的 Lv a-b，id 与 Lv 数字一致）
* - 形式：双打、单打都收（标题关键词粗分，仅用于排序时双打优先）
* - 状态：募集中、未满员、未中止、未过报名截止；排除レッスン/ピックルボール/体験
* - 性别：排除女子限定类（标题含 女子/女性限定/女ダブ/レディース 且不含 男女/ミックス 等混合信号）
* - 价格：详情页 priceOverview 按时长折算到 2 小时后比上限；
* 白天（开始 <17:00）≤500 円、晚上（开始 ≥17:00）≤700 円（2026-12-05 由 600 放宽）；越便宜越靠前
* - 时段：平日开始时间在 11:00–17:00 之间的排除（用户没空）；周末与日本祝日全天都收（2026-12-05 定）
* - 冲突：与 tennis-bot 已预约（data/bookedSlots.json，本机读取）时间重叠的排除；
* 相接不算冲突（续场可以）。文件路径可用 TB_BOOKED_FILE 覆盖，缺失时告警并跳过此过滤
* - 时间窗：从现在到「次月的 12 号」为止（用户 2026-12-05 定；--days=N 或 --until=YYYY-MM-DD 可覆盖）
*
* 用法：node tbscan.js [--days 7] [--json]
*/
'use strict'
const vm = require('vm')

const PLACES = [
['0100160002', '西葛西テニスコート'],
['0100160003', '小岩テニスコート'],
['0100160004', '谷河内テニスコート'],
['0100160005', '江戸川区スポーツランド'],
['0100160006', '水辺のスポーツガーデン'],
['0101310006', 'ふなばし三番瀬海浜公園'],
['0100750006', '美浜テニスコート'],
['0100760001', 'クリーンセンターテニスコート'],
['0100760002', '塩浜市民体育館'],
['0100760003', '菅野終末処理場テニスコート'],
['0100760004', '福栄スポーツ広場'],
['0100760005', '国府台テニスコート'],
['0100760006', 'J:COM北市川スポーツパーク'],
['0100760007', '塩焼中央公園テニスコート'],
['0100760008', '行徳中央公園テニスコート']
]
// 自己主催的活动不收（用户本人，TennisBear 昵称）
const SELF_NAMES = ['とうや']
const LEVEL_TARGET = 5 // 等级规则（用户 2026-12-05 改定）：区间包含 Lv5 即可（原为整体落在 4–6 内）
const DAY_CAP = 500
const EVE_CAP = 700
// 晚上时段起点按月 = 照明点灯时刻（用户 2026-12-05 指示按官方表写进系统）：
// 江戸川区・市川市官方表一致——11~1月 16 时、2・3・10月 17 时、4~9月 18 时（船橋・浦安官方未公布起点表，同表近似）
const EVE_FROM_BY_MONTH = [16, 17, 17, 18, 18, 18, 18, 18, 18, 17, 16, 16] // 下标 = 月-1
const isEvening = (d) => d.getHours() >= EVE_FROM_BY_MONTH[d.getMonth()]
const UA = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'}

async function materialize(url) {
const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000)})
if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
const html = await res.text()
const m = html.match(/window\.__NUXT__=([\s\S]*?)<\/script>/)
if (!m) throw new Error('no NUXT payload: ' + url)
const sandbox = { window: {}}
vm.createContext(sandbox)
vm.runInContext(`window.__NUXT__=${m[1]}`, sandbox, { timeout: 10000})
return sandbox.window.__NUXT__
}

async function loadBookedIntervals(now) {
const fs = require('fs')
const path = require('path')
const candidates = [
process.env.TB_BOOKED_FILE,
path.join(__dirname, '../../data/bookedSlots.json'),
path.join(process.env.HOME, 'apps/tennis-bot/data/bookedSlots.json')
].filter(Boolean)
const file = candidates.find(f => fs.existsSync(f))
let arr = null
if (file) {
try { arr = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { arr = null }
}
if (arr == null) {
// 本地无文件时（如服务跑在监控机）：从预订机 booking-service 的日程接口取（形状与 bookedSlots 相同）
const api = process.env.TB_BOOKED_API || 'http://osg22.3188888.xyz:6500/api/booked/schedule'
try {
const res = await fetch(api, { signal: AbortSignal.timeout(15000) })
arr = await res.json()
} catch (e) {
console.error(`[warn] 已预约数据获取失败（文件与接口都不可用：${e.message}），跳过冲突过滤`)
return []
}
}
if (!Array.isArray(arr)) arr = arr.slots || arr.items || []
const out = []
for (const b of arr) {
if (!b?.date || !b?.time) continue
const m = String(b.time).match(/^(\d{1,2})(?::\d{2})?-(\d{1,2})(?::\d{2})?$/)
if (!m) continue
const start = new Date(`${b.date}T${String(m[1]).padStart(2, '0')}:00:00+09:00`)
const end = new Date(`${b.date}T${String(m[2]).padStart(2, '0')}:00:00+09:00`)
if (end > now) out.push({ start, end })
}
return out
}

function isWomenOnly(title) {
const t = String(title || '')
if (!/女子|女性限定|女ダブ|レディース|女性のみ|女性専用/.test(t)) return false
if (/男女|男子も|ミックス|MIX|男性も|男性歓迎/.test(t)) return false
return true
}

// 展示用关键词提取（用户定：不要完整题目，只摘关键信息）：按固定顺序扫标题，命中即收，最多 4 个
const KEYWORD_RULES = [
[/シングルス|シングル/, 'シングルス'],
[/ダブルス|ダブ/, 'ダブルス'],
[/ミックス|MIX/i, 'ミックス'],
[/ストローク/, 'ストローク'],
[/ラリー/, 'ラリー'],
[/ボレー/, 'ボレー'],
[/サーブ/, 'サーブ'],
[/リターン/, 'リターン'],
[/基礎/, '基礎練'],
[/実戦/, '実戦'],
[/試合|ゲーム/, '試合'],
[/乱打/, '乱打'],
[/練習/, '練習']
]
function extractKeywords(title) {
const t = String(title || '')
const out = []
for (const [re, label] of KEYWORD_RULES) {
if (re.test(t) && !out.includes(label)) out.push(label)
if (out.length >= 4) break
}
return out
}

// 场地类型（コートサーフェス）提取：标题与活动正文里写了才有
const SURFACE_RULES = [
[/オムニ/, 'オムニ'],
[/ハード/, 'ハード'],
[/クレー/, 'クレー'],
[/カーペット/, 'カーペット'],
[/人工芝/, '人工芝']
]
function extractSurface(text) {
const t = String(text || '')
for (const [re, label] of SURFACE_RULES) if (re.test(t)) return label
return ''
}

function playType(title) {
const t = String(title || '')
const doubles = /ダブルス|ダブ|Ｗ|W練習|男ダブ|女ダブ|ミックス/.test(t)
const singles = /シングルス|シングル/.test(t)
if (doubles &&!singles) return '双打'
if (singles &&!doubles) return '单打'
return '双打' // 两者都提或都没提：多数为双打练习/比赛，默认按双打对待
}

// 日本祝日表（Map 'YYYY-MM-DD' → 祝日名）：拉取失败则只按周六日判断，不阻断扫描
async function loadHolidays() {
try {
const res = await fetch('https://holidays-jp.github.io/api/v1/date.json', { signal: AbortSignal.timeout(15000) })
const j = await res.json()
return new Map(Object.entries(j))
} catch (e) {
console.error(`[warn] 祝日表拉取失败（${e.message}），仅按周六日判断周末`)
return new Map()
}
}

function listFilter(e, now, until, holidays) {
if (!e ||!e.startDatetimeString) return false
const start = new Date(e.startDatetimeString)
if (start < now || start > until) return false
const sh = start.getHours()
const dow = start.getDay()
const isOffDay = dow === 0 || dow === 6 || (holidays && holidays.has(e.startDatetimeString.slice(0, 10)))
if (!isOffDay && sh >= 11 && sh < 17) return false // 平日 11:00–17:00 开始的没空；周末祝日全天
if (e.isFull || e.callOff) return false
if (e.wanted!== true) return false
const tri = e.eventListTriangle?.text || ''
if (/満員|締切/.test(tri)) return false
if (e.lessonFlg || e.pickleballFlg || e.trialFlg) return false
if (!e.minLevel ||!e.maxLevel) return false
if (!(e.minLevel.id <= LEVEL_TARGET && e.maxLevel.id >= LEVEL_TARGET)) return false
if (e.organizer?.name && SELF_NAMES.includes(e.organizer.name)) return false // 自己主催
if (isWomenOnly(e.eventTitle)) return false
if (/ジュニア/.test(String(e.eventTitle || ''))) return false
return true
}

async function main() {
const args = process.argv.slice(2)
const daysArg = args.find(a => a.startsWith('--days='))
const untilArg = args.find(a => a.startsWith('--until='))
const asJson = args.includes('--json')
const now = new Date()
let until
if (untilArg) {
until = new Date(untilArg.split('=')[1] + 'T23:59:59+09:00')
} else if (daysArg) {
until = new Date(now.getTime() + Number(daysArg.split('=')[1]) * 24 * 3600 * 1000)
} else {
// 默认到次月 12 号（含当日，JST）
const y = now.getFullYear(), mo = now.getMonth()
until = new Date(new Date(y, mo + 1, 12, 23, 59, 59).getTime())
}
const days = Math.round((until - now) / 86400000)
const stats = { listed: 0, passedList: 0, noPrice: 0, overCap: 0, conflict: 0 }
const booked = await loadBookedIntervals(now)
const holidays = await loadHolidays()
const candidates = []
for (const [code, name] of PLACES) {
let nx
try {
nx = await materialize(`https://www.tennisbear.net/place/${code}/events`)
} catch (err) {
console.error(`[warn] ${name} 拉取失败: ${err.message}`)
continue
}
const list = nx.state?.feature?.place?.placeEventList?.PlaceEventList?.eventList || []
stats.listed += list.length
for (const e of list) {
if (listFilter(e, now, until, holidays)) candidates.push(e)
}
}
stats.passedList = candidates.length
const matches = []
// 详情页小并发拉价格
const queue = [...candidates]
const workers = Array.from({ length: 3}, async () => {
while (queue.length) {
const e = queue.shift()
let ev
try {
const dx = await materialize(`https://www.tennisbear.net/event/${e.id}/info`)
ev = dx.state?.feature?.event?.eventDetail?.EventDetail?.event
} catch { continue}
if (!ev) continue
if (ev.organizer?.name && SELF_NAMES.includes(ev.organizer.name)) continue // 自己主催（详情侧兜底）
if (ev.isFull || ev.callOff || ev.isAfterDeadline) continue
const price = ev.priceOverview
if (price == null) { stats.noPrice++; continue}
const start = new Date(ev.startDateTime)
const end = new Date(ev.endDateTime)
if (booked.some(iv => start < iv.end && iv.start < end)) { stats.conflict++; continue }
const hours = (end - start) / 3600000
if (!(hours > 0)) continue
const per2h = Math.round(price * 2 / hours)
// 按人数分档（用户 2026-12-05 定）：定員 4 人且标题含ダブルス的，白天上限 600、晚上上限 800（均为折 2h 口径）
const is4Doubles = ev.maxParticipantsNumber === 4 && /ダブルス|ダブ|doubles/i.test(ev.eventTitle || '')
const dayCap = is4Doubles ? 600 : DAY_CAP
const eveCap = is4Doubles ? 800 : EVE_CAP
const cap = isEvening(start) ? eveCap : dayCap
// 长时场（3–4h，用户 2026-12-05 定）：不用折 2h 上限，改用长时专用口径——
// 白天看总价：3h ≤750 円 / 4h ≤1000 円（中间时长就近档；4 人双打按 600 口径缩放为 900/1200）；
// 晚上看时均：≤350 円/h（4 人双打按 800 口径为 ≤400 円/h）
let pass
if (hours >= 3 && hours <= 4) {
pass = isEvening(start) ? (price / hours) <= eveCap / 2 : price <= (hours < 3.5 ? dayCap * 1.5 : dayCap * 2)
} else {
pass = per2h <= cap
}
if (!pass) { stats.overCap++; continue}
matches.push({
id: ev.id,
title: ev.eventTitle,
keywords: extractKeywords(ev.eventTitle),
surface: extractSurface(`${ev.eventTitle}\n${ev.eventContents || ''}`),
organizer: ev.organizer?.name || e.organizer?.name || '',
organizerImage: ev.organizer?.imageUrl || e.organizer?.imageUrl || '',
place: ev.place?.name || e.place?.name || '',
holiday: holidays.get(ev.startDateTime.slice(0, 10)) || null,
start: ev.startDateTime,
end: ev.endDateTime,
hours,
lv: `${ev.minLevel?.id}-${ev.maxLevel?.id}`,
price,
per2h,
cap,
seats: `${ev.nowParticipantsNumber}/${ev.maxParticipantsNumber}`,
type: playType(ev.eventTitle),
url: `https://www.tennisbear.net/event/${ev.id}/info`
})
}
})
await Promise.all(workers)
matches.sort((a, b) => a.per2h - b.per2h || a.start.localeCompare(b.start))
if (asJson) {
console.log(JSON.stringify({ stats, matches}, null, 1))
return
}
console.log(`扫描 ${PLACES.length} 个场：列表事件 ${stats.listed}，过列表筛选 ${stats.passedList}，其中价格未标 ${stats.noPrice}、超上限 ${stats.overCap}、与已预约冲突 ${stats.conflict}，最终符合 ${matches.length}（扫到 ${until.toISOString().slice(0, 10)}）`)
for (const m of matches) {
const d = new Date(m.start)
const wd = '日月火水木金土'[d.getDay()]
const hh = (x) => `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`
console.log(`${d.getMonth() + 1}/${d.getDate()}(${wd}) ${hh(d)}-${hh(new Date(m.end))} ${m.place}｜${m.type}｜Lv${m.lv}｜${m.price}円（折2h ${m.per2h}円）｜${m.seats}人｜${m.title}`)
console.log(` ${m.url}`)
}
}

main().catch(e => { console.error('FAIL:', e.message); process.exit(1)})
