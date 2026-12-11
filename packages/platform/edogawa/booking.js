/**
 * Edogawa 预约执行
 *
 * 日常路径 bookSlot（2026-12-02 起 API 优先）：游客 HTTP 导航拿时间页 →
 * 同一 cookie jar 上 HTTP 登录 → postTimeNext → submitViaApi；技术失败
 * 回退下面的浏览器流程（行为与原实现一致）：
 *  Home → … → SearchCondition → 勾选该时段全部 some cells → Next → 合并时间页
 *    （跨面拼接如 "IF" 会一次勾选 I面+F面 的 some cells，合并页含多个 Place）
 *    → 按拼接序列逐小时勾选目标时段 → 次へ進む → (登录) → 申请明细 → 申込 → 确认弹窗 はい
 * 放号路径（prepareSession / bookBatchesWithPreparedSession）见文件后半。
 */
const { chromium } = require('playwright')
const { humanType, humanPause, humanPauseAfterInput, setHumanPauseRange, captureFailureEvidence, jstParts, parseHHMM, formatDateDisplayFromIso } = require('@tennis-bot/utils')
const core = require('@tennis-bot/core')
const {
  USER_AGENT,
  navigateToMonth,
  queryMonth,
  buildNextPayload,
  extractToken,
  extractInputs,
  isTennisCourt,
  normalizeName,
  todayJst,
  addDaysJst,
  daysToEndOfNextMonth
} = require('./flow')
const { submitViaApi, postTimeNext } = require('./api-submit')
const { loginViaHttp, createHttpClient, performLogin } = require('./http-login')

// 当天放号时刻（JST，毫秒时间戳），来自 RELEASE_REMINDER.OPEN_AT（默认 12:00）
// 注意：parseHHMM 返回 [h, mi] 数组（或 null），不是 { h, m }。
// now 是毫秒时间戳（默认 Date.now()）；jstParts 只认数字，Date 对象会被
// 字符串拼接丢掉 +9h，所以这里先归一化。
function getReleaseOpenMs(platformConfig, now = Date.now()) {
  const t = now instanceof Date ? now.getTime() : now
  const rr = (platformConfig && platformConfig.RELEASE_REMINDER) || {}
  const parsed = parseHHMM(rr.OPEN_AT || '12:00') || [12, 0]
  const p = jstParts(t)
  return Date.UTC(p.y, p.mo - 1, p.d, parsed[0] - 9, parsed[1])
}

// 预热抢场循环的截止时间（JST，毫秒时间戳）：OPEN_AT + 30 分钟
// （12:00 开抢 → 12:30 截止；2026-12-02 用户拍板从 12:10 延长，给瞬时失败留重试余量）。
// 三处时间必须对齐：本截止、monitor 周末限定扫描窗口的结束（12:30，utils
// RELEASE_WEEKEND_SCAN_END_MIN）、booking-service 停靠会话销毁上限（截止 + 5 分钟，
// 会话必须活得比循环久）。仅预热路径使用。
function getGrabDeadlineMs(platformConfig, now = Date.now()) {
  return getReleaseOpenMs(platformConfig, now) + 30 * 60 * 1000
}

// 里程碑短耗时（PR #31，与 utils/log-timestamp 的 formatDurationShort 同口径）：
// <60s 一位小数秒（2.9s），≥60s 用 XmSSs（2m38s）。仅里程碑日志用。
function fmtDurationMs(ms) {
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  const m = Math.floor(s / 60)
  return `${m}m${String(s % 60).padStart(2, '0')}s`
}

// "12:00" / "12:30" → 1200 / 1230
function toHHMM(timeStr) {
  const s = String(timeStr || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  const m = s.match(/(\d{1,2})\s*[:：]?\s*(\d{2})?/)
  if (!m) return NaN
  return Number(m[1]) * 100 + Number(m[2] || 0)
}

// "水辺テニスＡ面" → "A"；"Ａ面" → "A"；兜底取名字首字符（与 core.courtLetter 一致）
function courtLetter(court) {
  const name = String(court || '')
  const m = name.match(/([Ａ-Ｚ])(?=面)/)
  if (m) return String.fromCharCode(m[1].charCodeAt(0) - 0xFEE0)
  const m2 = name.match(/([A-Z])(?=面)/)
  if (m2) return m2[1]
  return name.slice(0, 1) || '?'
}

// "IF" → [{letter:'I',hours:1},{letter:'F',hours:1}]；"A2B" → A1h+B2h；"2A" → A2h
function parseCourts(courtsStr) {
  const s = String(courtsStr || '')
  if (!s) return []
  const groups = []
  const re = /(\d+(?:\.\d+)?)?([^\d])/g
  let m
  while ((m = re.exec(s)) !== null) {
    groups.push({ letter: m[2], hours: m[1] ? Number(m[1]) : 1 })
  }
  return groups
}

// 把拼接序列展开成逐小时期望表 { startH+k*100: letter }；总时长与时段不符时返回 null
function buildExpectedSchedule(startH, endH, courtGroups) {
  const expected = {}
  let cur = startH
  for (const g of courtGroups) {
    for (let i = 0; i < g.hours; i++) {
      expected[cur] = g.letter
      cur += 100
    }
  }
  const totalHours = (endH - startH) / 100
  if (Object.keys(expected).length !== totalHours) return null
  return expected
}

// context.request 共享浏览器 cookie，封装成扫描同款 req(path, {method, headers, body})
function createReq(context, baseUrl) {
  return async (path, opts = {}) => {
    const url = baseUrl + path
    const headers = { 'User-Agent': USER_AGENT, ...(opts.headers || {}) }
    if (opts.method === 'POST') {
      return context.request.post(url, { headers, data: opts.body })
    }
    return context.request.get(url, { headers })
  }
}

// 单日查询的 DisplayTerm：页面表示期間四档 1日/1週間/2週間/1ヶ月 对应
// 值 1/2/3/4（buildPeriodPlan 里 2=1週間、3=2週間、4=1ヶ月，与此一致）。
// 单日查询只返回当天的数据（响应和 Next 模型都比整月小得多，抢场更快）。
// 该值是按四档顺序推断的、未经站点实测确认：若站点不接受，
// queryMonth 会返回空模型，调用方会回退到整期查询（见 getBatchTimePageUrl）。
const SINGLE_DAY_TERM = '1'

// 单日查询：SearchCondition 只查 dateKey 当天（DisplayTerm=1日）。
// 返回 AvailabilitySelectDays 数组（只有当天）；查询失败/为空返回 []。
async function querySingleDay(req, formFields, token3, dateKey) {
  return queryMonth(req, formFields, token3, dateKey, SINGLE_DAY_TERM)
}

// 判断一段 HTML 是否日期选择页（AvailabilityCheckApplySelectDays）。
// 预约完成后直接访问该页会被站点挡回（正文含“Homeに戻り”），此时须
// 回 Home 重走完整导航链；Home 页本身不含 SearchCondition 表单。
function isSelectDaysPage(html) {
  const t = String(html || '')
  if (t.includes('Homeに戻り')) return false
  return t.includes('SearchCondition')
}

// 用已查到的月/日视图模型 + some cells 走 Next，返回时间页完整地址。
// Next 的模型必须匹配当前 session 的 SearchCondition（startDate/displayTerm
// 与刚查过的 queryMonth 一致），所以每次 queryMonth 后紧跟本次 Next。
async function nextToTimePage(req, month, someCells, formFields, token3, startDate, displayTerm) {
  const fd4 = buildNextPayload(month, someCells, formFields, token3, startDate, displayTerm)
  const res = await req('/user/AvailabilityCheckApplySelectDays/Next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: fd4.toString()
  })
  const nextBody = await res.text()
  if (!nextBody.includes('Result')) throw new Error(`Next 异常响应: ${nextBody.slice(0, 120)}`)
  const nextInfo = JSON.parse(JSON.parse(nextBody))
  if (nextInfo.Result !== 'Ok') throw new Error(`Next 失败: ${JSON.stringify(nextInfo.Information)}`)
  const timePath = nextInfo.Information?.MessageId || ''
  if (!timePath) throw new Error('未获得时间页地址')
  return timePath
}

// 在月视图中定位 (facility, court, date) 的 some cell；面名不匹配时退而求其次取同设施同日期的其它面
function findSomeCell(month, slotData) {
  const place = normalizeName(slotData.place)
  const court = normalizeName(slotData.court)
  const date = String(slotData.date || '').slice(0, 10)
  let fallback = null
  for (const d of month) {
    if (normalizeName(d.FacilityName) !== place) continue
    for (const r of d.Rows || []) {
      if (!isTennisCourt(r.ObjectName, d.FacilityName)) continue
      for (const c of r.Cells || []) {
        if (c.Status !== 'some') continue
        if (!c.UseDate || c.UseDate.slice(0, 10) !== date) continue
        const rec = { facility: d, row: r, cell: c }
        if (!fallback) fallback = rec
        if (court && normalizeName(r.ObjectName) === court) return rec
      }
    }
  }
  return fallback
}

// 取 (facility, date) 下所有 some cell，并按拼接序列字母过滤（无序列则全取）
// 多 some cell 一起 Next 会得到包含多个面（Place）的合并时间页，用于跨面拼接预约
function findSomeCells(month, slotData) {
  const place = normalizeName(slotData.place)
  const date = String(slotData.date || '').slice(0, 10)
  const seqLetters = parseCourts(slotData.courts).map(g => g.letter)
  const out = []
  for (const d of month) {
    if (normalizeName(d.FacilityName) !== place) continue
    for (const r of d.Rows || []) {
      if (!isTennisCourt(r.ObjectName, d.FacilityName)) continue
      if (seqLetters.length && !seqLetters.includes(courtLetter(r.ObjectName))) continue
      for (const c of r.Cells || []) {
        if (c.Status !== 'some') continue
        if (!c.UseDate || c.UseDate.slice(0, 10) !== date) continue
        out.push({ facility: d, row: r, cell: c })
      }
    }
  }
  return out.slice(0, 10)
}

// 时间页 SSR 模型中勾选目标时段：
//   - 有 courts 拼接序列（如 "DB"/"IF"）→ 逐小时按序列字母选对应面
//   - 无序列 → 精确匹配面名，未命中退到同设施其它网球面
async function selectTimeCells(page, slotData) {
  const startH = toHHMM(slotData.start)
  const endH = toHHMM(slotData.end)
  const courtNorm = normalizeName(slotData.court)
  const expected = buildExpectedSchedule(startH, endH, parseCourts(slotData.courts))
  return page.evaluate(({ startH, endH, courtNorm, expected }) => {
    const m = document.documentElement.innerHTML.match(/model: JSON\.parse\(\"((?:[^"\\]|\\.)*)\"\)/)
    if (!m) return { ok: false, reason: '未找到时间页 SSR 模型' }
    const model = JSON.parse(JSON.parse(`"${m[1]}"`))
    const list = model.AvailabilityTime?.FacilityList || []
    const norm = s => String(s || '')
      .replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/\s+/g, '')
    const letterOf = name => {
      const n = String(name || '')
      const m1 = n.match(/([Ａ-Ｚ])(?=面)/)
      if (m1) return String.fromCharCode(m1[1].charCodeAt(0) - 0xFEE0)
      const m2 = n.match(/([A-Z])(?=面)/)
      if (m2) return m2[1]
      return n.slice(0, 1) || '?'
    }
    const spanOf = c => Number(c.TimeTo) - Number(c.TimeFrom)
    const candidates = []
    for (let fi = 0; fi < list.length; fi++) {
      for (let ti = 0; ti < (list[fi].Tables || []).length; ti++) {
        for (let pi = 0; pi < (list[fi].Tables[ti].Places || []).length; pi++) {
          const p = list[fi].Tables[ti].Places[pi]
          const placeNorm = norm(p.ObjectName)
          for (let ci = 0; ci < (p.Cells || []).length; ci++) {
            const c = p.Cells[ci]
            if (c.Status !== 'vacant') continue
            if (Number(c.TimeFrom) < startH || Number(c.TimeTo) > endH) continue
            candidates.push({ fi, ti, pi, ci, c, placeNorm, letter: letterOf(p.ObjectName) })
          }
        }
      }
    }

    const pick = []
    const missing = []
    if (expected) {
      // 逐小时选面：每个整点时段归入期望字母，同小时只选覆盖该整小时的最佳 cell
      const byHour = {}
      for (const e of candidates) {
        const ownerHour = Math.floor(Number(e.c.TimeFrom) / 100) * 100
        if (!expected[ownerHour]) continue
        if (e.letter !== expected[ownerHour]) continue
        if (Number(e.c.TimeFrom) > ownerHour || Number(e.c.TimeTo) < ownerHour + 100) continue
        if (!byHour[ownerHour] || spanOf(e.c) > spanOf(byHour[ownerHour].c)) byHour[ownerHour] = e
      }
      for (const h of Object.keys(expected).map(Number).sort((a, b) => a - b)) {
        if (byHour[h]) pick.push(byHour[h])
        else missing.push({ hour: h, letter: expected[h] })
      }
    } else {
      // 兜底：精确面命中优先，否则全选（面名出入时）
      const exacts = candidates.filter(e => courtNorm && e.placeNorm === courtNorm)
      pick.push(...(exacts.length ? exacts : candidates))
    }

    let selected = 0
    const log = []
    for (const e of pick) {
      const sel = `input[name="AvailabilityTime.FacilityList[${e.fi}].Tables[${e.ti}].Places[${e.pi}].Cells[${e.ci}].IsSelected"]`
      const inp = document.querySelector(sel)
      if (inp) { inp.value = 'True'; selected++; log.push(`${e.letter} ${e.c.TimeFrom}-${e.c.TimeTo}`) }
    }
    const selectedCells = pick.map(e => ({ letter: e.letter, from: Number(e.c.TimeFrom), to: Number(e.c.TimeTo) }))
    return { ok: selected > 0, selected, expectedCount: expected ? Object.keys(expected).length : 0, missing, selectedCells, log }
  }, { startH, endH, courtNorm, expected })
}

function fmtTime(hhmm) {
  const h = Math.floor(hhmm / 100)
  const m = hhmm % 100
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

// 把同面连续的时段合并成一段，用于提示文案（[A16-17, A17-18] → [A16-18]）
function mergeSegments(segments) {
  const sorted = segments.slice().sort((a, b) => a.from - b.from)
  const out = []
  for (const s of sorted) {
    const last = out[out.length - 1]
    if (last && last.letter === s.letter && last.to === s.from) last.to = s.to
    else out.push({ letter: s.letter, from: s.from, to: s.to })
  }
  return out
}

function segmentsText(segments) {
  return segments.map(s => `${s.letter}面 ${fmtTime(s.from)}-${fmtTime(s.to)}`).join(', ')
}

// opts.fast（预热抢场）：不等 networkidle/固定 1.5s；明细页、表单或错误弹窗
// 任一出现即继续（20s 上限；超时不抛错，后续填表会校验表单是否存在）。
// 常规路径默认 false，保持原行为。
async function clickNext(page, opts = {}) {
  await page.locator('.fixed-bottom ul.buttons button[class*="btn-primary"]').click({ timeout: 20000 })
  if (opts.fast) {
    await waitForCondition(page, () => page.evaluate(() => {
      if (location.href.includes('AvailabilityCheckApplyDetail')) return true
      if (document.querySelector('input[name$=".Reservation.Number"]')) return true
      if (document.querySelector('.modal-dialog')) return true
      return false
    }), 20000)
    return
  }
  await page.waitForLoadState('networkidle').catch(() => {})
  await page.waitForTimeout(1500)
}

async function handleLogin(page) {
  console.log('[edogawa] 需要登录')
  await humanPause()
  await humanType(page.locator('#UserLoginInputModel_Id'), process.env.EDOGAWA_USER_ID)
  await humanPause()
  await humanType(page.locator('#password'), process.env.EDOGAWA_PASSWORD)
  await humanPause()
  await page.click('.buttons button:has-text("ログイン")')
  await page.waitForLoadState('networkidle').catch(() => {})
  await page.waitForTimeout(2000)
}

/**
 * 预热专属：先登录（放号窗口专用）。
 * 流程（按用户描述）：Home → 点右上 ログイン → 登录页填 ID/密码 → 点
 * <ul class="buttons"> 内的 ログイン → 回到 Home。表单填写复用 handleLogin。
 * 返回 true 表示页面出现 ログアウト / マイページ（确认已登录）；否则只记
 * 警告并不失败——后续导航会暴露认证状态。常规路径不用它（仍按今天的流程，
 * 扫描时不带 token，预约时才在 Next 后登录）。
 */
async function loginFirst(page, baseUrl) {
  console.log('[edogawa] 预热：先登录（放号窗口专用）')
  await page.goto(`${baseUrl}/user/Home`, { waitUntil: 'domcontentloaded' })
  // 等入口文本出现而不是固定等 1500ms：2026-11-12 预热就栽在这里——放号日
  // 页面慢/异常时 1.5 秒根本不够，旧代码没等到就直接判失败且不留任何诊断。
  // 等待条件同时认 ログイン（未登录）和 ログアウト（已登录）两种状态。
  const waitEntry = async (timeoutMs) => page.waitForFunction(() => {
    const t = document.body ? document.body.innerText : ''
    return t.includes('ログイン') || t.includes('ログアウト') ||
      !!document.querySelector('a[href*="Login" i]')
  }, { timeout: timeoutMs }).then(() => true).catch(() => false)
  if (!await waitEntry(15000)) {
    console.log('[edogawa] 预热：等待 ログイン/ログアウト 文本超时，重载 Home 重试一次')
    await page.goto(`${baseUrl}/user/Home`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await waitEntry(10000)
  }
  const clicked = await page.evaluate(() => {
    const norm = s => (s || '').replace(/\s+/g, ' ').trim()
    const cands = [...document.querySelectorAll('a, button, input, [role="button"], [onclick]')]
    const textOf = n => norm(n.textContent) || norm(n.value) ||
      norm(n.getAttribute('aria-label')) || norm(n.getAttribute('title')) ||
      norm(n.querySelector('img')?.getAttribute('alt'))
    // 已登录的会话 Home 上是 ログアウト：这不是失败，直接算登录完成
    if (cands.some(n => textOf(n).includes('ログアウト'))) return { already: true }
    // 多策略兜底找 ログイン：文本/value/aria-label/title/子图 alt 任一命中即可；
    // 不再排除 form 内的元素（未确证入口不在 form 内，排除只会漏）
    const el = cands.find(n => {
      if (!textOf(n).includes('ログイン')) return false
      if (n.tagName === 'INPUT' && !/^(submit|button)$/i.test(n.type || '')) return false
      return true
    })
    if (!el) return null
    const tag = el.tagName.toLowerCase()
    const cls = (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) || ''
    el.click()
    return { tag, cls: String(cls), text: norm(el.textContent || el.value || '').slice(0, 30) }
  })
  if (clicked && clicked.already) {
    console.log('[edogawa] 预热：Home 已是登录状态（出现 ログアウト），跳过登录步骤')
    return true
  }
  if (!clicked) {
    // 失败自证：把当时页面状态记进日志，下次不用再向用户要截图
    const diag = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      clickables: [...document.querySelectorAll('a, button, input[type=submit], input[type=button]')]
        .slice(0, 40).map(n => `${n.tagName}:${((n.textContent || n.value || n.getAttribute('aria-label') || '') + '').trim().slice(0, 20)}`),
      bodyHead: (document.body ? document.body.innerText : '').slice(0, 300)
    })).catch(() => null)
    console.log('[edogawa] 预热登录失败诊断:', JSON.stringify(diag))
    await page.screenshot({ path: `logs/prewarm-login-fail-${Date.now()}.png` }).catch(() => {})
    throw new Error('预热登录失败：Home 页未找到 ログイン 入口（诊断已记日志）')
  }
  console.log('[edogawa] 预热：点击 ログイン 入口:', JSON.stringify(clicked))
  await page.waitForURL(/Login/i, { timeout: 15000 })
  await page.waitForTimeout(1000)
  await handleLogin(page)
  await page.waitForURL(/Home/i, { timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(1000)
  const loggedIn = await page.evaluate(() => {
    const t = document.body ? document.body.innerText : ''
    return t.includes('ログアウト') || t.includes('マイページ')
  })
  if (loggedIn) {
    console.log('[edogawa] 预热：登录成功（页面出现 ログアウト / マイページ）')
  } else {
    console.log('[edogawa] 预热：警告——登录后未在页面找到 ログアウト / マイページ，继续导航（后续步骤会暴露认证状态）')
  }
  return loggedIn
}

async function fillApplyDetail(page, platformConfig) {
  const purposeLabel = platformConfig.BOOK_PURPOSE || 'テニス（硬・軟式）'
  const people = platformConfig.BOOK_PEOPLE != null ? String(platformConfig.BOOK_PEOPLE) : '6'
  const eventName = platformConfig.BOOK_EVENT_NAME || 'テニス練習'

  // 用途 radio：每个利用枠可能各有一个 radio 组，逐个勾选（已选中的再次点击无副作用）
  const purposeLabels = page.locator(`label.custom-control-label:has-text("${purposeLabel}")`)
  const purposeCount = await purposeLabels.count()
  for (let i = 0; i < purposeCount; i++) {
    await purposeLabels.nth(i).click()
    await humanPause()
  }

  // 利用枠表格循环：站点按利用枠（可能按小时拆成多个表格）分别填 利用人数 + 催し物名
  const numberInputs = page.locator('input[name$=".Reservation.Number"][type="number"]')
  const itemCount = await numberInputs.count()
  if (itemCount === 0) throw new Error('未找到利用人数输入框')
  for (let i = 0; i < itemCount; i++) {
    await humanType(numberInputs.nth(i), people)
    await humanPauseAfterInput()
    const itemIdx = await numberInputs.nth(i).evaluate(el => {
      const m = el.name.match(/Items\[(\d+)\]/)
      return m ? m[1] : null
    })
    if (itemIdx != null) {
      const content = page.locator(`input[name="AvailabilityDetailModel.Items[${itemIdx}].Reservation.ObjectContents[1].Content"][type="text"]`)
      if (await content.count() > 0) {
        await humanType(content, eventName)
        await humanPauseAfterInput()
      }
    }
  }
  console.log(`[edogawa] 勾选用途 radio ×${purposeCount}, 填写利用枠 ×${itemCount}`)

  // 同意条款：label 点击绕过隐藏 checkbox 与 fixed-bottom 栏遮挡
  const agreeClicked = await page.evaluate(() => {
    const lbl = [...document.querySelectorAll('label.custom-control-label')]
      .find(l => l.textContent.includes('すべての注意事項を確認し、同意します'))
    if (lbl) { lbl.click(); return true }
    return false
  })
  if (!agreeClicked) throw new Error('未找到同意条款 label')
  await humanPause()
}

// 提交后轮询等待 URL 跳转（成功提交 → 服务端重定向到完成页）；超时返回是否已跳转
async function waitForUrlChange(page, preUrl, timeoutMs = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (page.url() !== preUrl) return true
    await page.waitForTimeout(500)
  }
  return page.url() !== preUrl
}

// 快路径（预热抢场）专用：短轮询等条件成立（默认每 100ms 查一次），
// 超时返回 false（不抛错，由调用方按“未就绪”处理）。步骤间不等固定时长。
async function waitForCondition(page, fn, timeoutMs = 20000, intervalMs = 100) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return true
    } catch { /* 未就绪，继续轮询 */ }
    await page.waitForTimeout(intervalMs)
  }
  try {
    return !!(await fn())
  } catch { return false }
}

const ERROR_JA_RE = /既に予約|すでに予約|予約されています|予約済み|申込済み|登録済み|申請済み|申込できません|申し込みできません|登録できません|予約できません|受付できません|空きがありません|空きがない|満席|失敗しました|時間切れ|タイムアウト|セッション|選択できません|不備|無効/
const ERROR_RE = /エラー|error/i

function isErrorLike(text) {
  const t = String(text || '')
  return ERROR_JA_RE.test(t) || ERROR_RE.test(t)
}

function findErrorText(bodyText) {
  const t = String(bodyText || '')
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean)
  for (const re of [ERROR_JA_RE, ERROR_RE]) {
    const line = lines.find(s => re.test(s))
    if (line) return line.slice(0, 200)
  }
  return ''
}

const OK_JA_RE = /予約番号|受付番号|予約受付|予約が完了|申込が完了|申し込みが完了|予約完了|申込完了|完了しました|正常に(予約|申込|登録)/

function findSuccessText(bodyText) {
  const t = String(bodyText || '')
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean)
  const line = lines.find(s => OK_JA_RE.test(s))
  return line ? line.slice(0, 120) : ''
}

// 申込按钮初始 disabled，填完表单后启用；点击后弹确认框，再点 はい。
// 点 はい 后必须验证真实结果：成功会跳转完成页，失败会停留在原页显示错误弹窗/文案。
// 只有确认成功才返回 ok:true，否则报出实际错误，避免"假预约成功"。
// opts.skipLoginCheck：预热路径（已登录）不检查登录跳转；常规路径默认 false，保持原行为。
// opts.fast（预热抢场）：申込后不等固定 2s，确认弹窗出现即继续；はい后只等 200ms
// （waitForUrlChange 轮询已能发现跳转）。常规路径默认 false，保持原行为。
async function submitApply(page, opts = {}) {
  const { skipLoginCheck = false, fast = false } = opts
  const enabled = await page.waitForFunction(() => {
    const btn = [...document.querySelectorAll('.fixed-bottom ul.buttons button')]
      .find(b => b.textContent.includes('申込'))
    return btn && !btn.disabled && !btn.hasAttribute('disabled')
  }, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!enabled) return { ok: false, message: '申込按钮一直不可用' }

  await humanPause()
  await page.locator('.fixed-bottom ul.buttons button:has-text("申込")').click({ timeout: 15000 })
  const confirmBtn = page.locator('.modal-dialog button:has-text("はい")')
  if (fast) {
    // 确认弹窗出现即继续（20s 上限；超时不抛错，下方 count 检查会判失败）
    await confirmBtn.waitFor({ state: 'attached', timeout: 20000 }).catch(() => {})
  } else {
    await page.waitForTimeout(2000)
  }

  if (await confirmBtn.count() === 0) {
    const modal = page.locator('.modal-dialog')
    if (await modal.count() > 0) {
      return { ok: false, message: `出现弹窗: ${(await modal.first().innerText()).slice(0, 200)}` }
    }
    return { ok: false, message: `未出现确认弹窗, URL: ${page.url()}` }
  }

  const preUrl = page.url()
  await humanPause()
  await confirmBtn.first().click()

  // 提交后等待最终结果（跳转或超时），再读取页面状态
  const urlChanged = await waitForUrlChange(page, preUrl, 20000)
  await page.waitForTimeout(fast ? 200 : 1500)
  await page.waitForLoadState('networkidle').catch(() => {})

  const finalUrl = page.url()
  const bodyText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')

  // 1. 会话失效：提交时被跳转到登录页（仅常规路径；预热路径已登录，不检查）
  if (!skipLoginCheck && /login/i.test(finalUrl)) {
    return { ok: false, message: '预约未成功（提交时会话失效，被跳转到登录页）' }
  }

  // 2. 错误弹窗 / 错误文案
  let modalText = ''
  try {
    if (await page.locator('.modal-dialog').count() > 0) {
      modalText = await page.locator('.modal-dialog').first().innerText()
    }
  } catch { modalText = '' }
  if (isErrorLike(modalText)) {
    return { ok: false, message: `预约未成功: ${modalText.trim().slice(0, 200)}` }
  }
  const errText = findErrorText(bodyText)
  if (errText) {
    return { ok: false, message: `预约未成功: ${errText}` }
  }

  // 3. 成功：完成文案；常规路径下 URL 跳转也可作证。
  //    预热路径只认完成文案，避免登录页跳转被误判为成功（该路径不做登录检查）。
  const okText = findSuccessText(bodyText)
  if (okText || (!skipLoginCheck && urlChanged)) {
    return { ok: true, url: finalUrl, note: okText }
  }

  // 4. 无法确认 → 保守判失败（附页面片段便于排查），不产生假成功记录
  console.log(`[edogawa] 预约提交后无法确认结果: ${(bodyText || finalUrl).slice(0, 200)}`)
  return { ok: false, message: `预约结果无法确认（提交后页面未跳转、也无错误提示）: ${(bodyText || finalUrl).slice(0, 150)}` }
}

// 从申请明细页抓取费用：
//   - 设施费: dt 含「施設使用料」的 dl，其 dd 金额求和
//   - 照明料: dt 含「備品使用料」的 dl，其 dd 金额求和
//   - 合计: class=total-fee 下 class=fee 的文本
// 任一缺失即返回 null（不阻断预约）
async function extractFee(page) {
  try {
    const total = await page
      .locator('.total-fee .fee')
      .first()
      .textContent({ timeout: 3000 })
      .then(t => parseYen(t))
      .catch(() => null)

    const sums = await page.evaluate(() => {
      const out = { facility: 0, lighting: 0 }
      for (const dl of document.querySelectorAll('dl.dl-item.mr-2')) {
        // 每个利用枠的费用行会在折叠体表单区重复一份（带 narrow wide 类），只统计 header 的实际行
        if (dl.classList.contains('narrow')) continue
        const dt = dl.querySelector('dt')
        const dd = dl.querySelector('dd')
        if (!dt || !dd) continue
        const label = dt.textContent || ''
        const n = parseInt(String(dd.textContent || '').replace(/[^\d]/g, ''), 10)
        if (Number.isNaN(n)) continue
        if (label.includes('施設使用料')) out.facility += n
        if (label.includes('備品使用料')) out.lighting += n
      }
      return out
    })

    const fee = {
      facility: sums.facility || null,
      lighting: sums.lighting || null,
      total: total ?? null
    }
    if (fee.facility == null && fee.lighting == null && fee.total == null) return null
    return fee
  } catch {
    return null
  }
}

// "1,234 円" / "1234円" → 1234；解析失败返回 null
function parseYen(text) {
  const m = String(text || '').match(/(\d[\d,]*)\s*円/)
  if (!m) return null
  return Number(m[1].replace(/,/g, ''))
}

/**
 * 日常预订共用导航（游客态，req 任意来源）：navigateToMonth → 先单日查询
 * （DisplayTerm=1 日，与放号批次链 getBatchTimePageUrl 同一走法：模型小、
 * 响应快，PR #37 实测整期导航占日常总耗时 78%）→ 找目标 some cells
 * （跨面拼接时段同时勾选多个面，一个 Next 打开合并时间页）→
 * SelectDays/Next → 时间页路径（/user/... 形式）。
 * 单日路线拿不到时间页（无结果 / Next 失败）→ 回退整期查询（原路径）：
 * 整期是权威口径，其结果决定最终成败。返回值带 fellBack 标记走的是
 * 整期回退（供 PR #37 计时行标注）。确定性失败（设施不可用 / 日期在
 * 窗口外 / 无空位 / Next 被拒）返回 { ok:false, message }，文案与原
 * bookSlot 逐字一致；网络等异常直接抛给调用方按技术失败处理。
 */
async function resolveDailyTimeUrl(req, slotData, scanDays, startOffset) {
  const nav = await navigateToMonth(req, [slotData.place], scanDays, startOffset)
  if (!nav) return { ok: false, message: `导航失败，设施 ${slotData.place} 不可用或站点变动` }
  const { formFields, token3, periods } = nav
  const dateKey = String(slotData.date || '').slice(0, 10)
  const period = periods.find(p => p.startDate <= dateKey && dateKey <= p.endDate)
  if (!period) {
    return { ok: false, message: `未找到 ${slotData.place} ${dateKey} 的空位（目标日期在扫描窗口外）` }
  }
  const toTimeUrl = timePath => (timePath.startsWith('.') ? '/user/' + timePath.slice(2) : timePath)
  // 在一份视图模型里收集目标 some cells（与原实现同一口径：拼接序列
  // 全取、无序列退到同设施同日任一面），最多 10 个
  const collectCells = month => {
    let cells = findSomeCells(month, slotData)
    if (cells.length === 0) {
      const legacy = findSomeCell(month, slotData)
      if (legacy) cells = [legacy]
    }
    return cells.slice(0, 10)
  }

  // 1) 单日查询：只查目标日，模型与 Next 载荷都比整期小得多
  try {
    const day = await querySingleDay(req, formFields, token3, dateKey)
    const dayCells = collectCells(day)
    if (dayCells.length > 0) {
      const timePath = await nextToTimePage(req, day, dayCells, formFields, token3, dateKey, SINGLE_DAY_TERM)
      return { ok: true, timeUrl: toTimeUrl(timePath), fellBack: false }
    }
    console.log(`[edogawa] 日常导航单日查询无结果，回退整期查询（${slotData.place} ${dateKey}）`)
  } catch (e) {
    console.log(`[edogawa] 日常导航单日查询失败（${e.message}），回退整期查询（${slotData.place} ${dateKey}）`)
  }

  // 2) 整期查询（原路径）：单日路线没拿到时间页时回退到这里定论
  const { startDate, displayTerm } = period
  const month = await queryMonth(req, formFields, token3, startDate, displayTerm)
  const someCells = collectCells(month)
  if (someCells.length === 0) {
    return { ok: false, message: `未找到 ${slotData.place} ${dateKey} 的空位（可能已被预约）`, fellBack: true }
  }
  let timePath
  try {
    timePath = await nextToTimePage(req, month, someCells, formFields, token3, startDate, displayTerm)
  } catch (e) {
    // 站点级拒绝（异常响应 / Result 非 Ok / 无时间页地址）维持原定论
    // 语义（{ ok:false, message } 与原实现逐字一致）；网络等异常照旧
    // 抛给调用方按技术失败处理
    if (e.message.startsWith('Next ') || e.message === '未获得时间页地址') {
      return { ok: false, message: e.message, fellBack: true }
    }
    throw e
  }
  return { ok: true, timeUrl: toTimeUrl(timePath), fellBack: true }
}

/**
 * 选格覆盖校验（纯函数，可单测）：窗口定义与 api-submit.js 的
 * selectModelCells 完全一致——窗口 = [toHHMM(slot.start), toHHMM(slot.end))，
 * 候选格是完整落在窗口内的逐时格。selectModelCells 对有 courts 拼接序列
 * 的 slot 已在 buildTimeNextPayload 里按逐小时期望表判完整性，但无序列的
 * 日常 slot 走「窗口内 vacant 全选」，只保证选中 ≥1 格：窗口内部分格被占
 * 时会少选。本函数用 postTimeNext 回报的 selectedCells（[{from,to}]，
 * HHMM 数值）做区间并集覆盖核对：逐小时单位 [h, h+100) 是否被选中区间
 * 完整覆盖。返回 { covered, total, complete }；窗口不可解析或
 * selectedCells 缺失时返回 null（无法判定，调用方按原行为继续）。
 */
function selectionCoverage(slotData, selectedCells) {
  const startH = toHHMM(slotData && slotData.start)
  const endH = toHHMM(slotData && slotData.end)
  if (!Number.isFinite(startH) || !Number.isFinite(endH) || endH <= startH) return null
  if (!Array.isArray(selectedCells)) return null
  const total = (endH - startH) / 100
  if (!Number.isInteger(total) || total <= 0) return null
  const ivs = selectedCells
    .map(c => [Number(c && c.from), Number(c && c.to)])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0])
  const merged = []
  for (const [a, b] of ivs) {
    const last = merged[merged.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  let covered = 0
  for (let h = startH; h < endH; h += 100) {
    if (merged.some(([a, b]) => a <= h && b >= h + 100)) covered++
  }
  return { covered, total, complete: covered === total }
}

// HHMM 数值（800）→ "08:00"（与 core.fmtMin 的零填充格式一致）
function hhmmToTimeStr(v) {
  const h = Math.floor(v / 100)
  const m = v % 100
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/**
 * 覆盖不完整时的剩余可订时段（纯函数，可单测）：把 selectedCells 的区间
 * 并集（与 selectionCoverage 同一合并方式）裁剪到请求窗口内，再按相同的
 * 逐小时覆盖口径切成最大连续段，每段合成一个可直接预约的 slot：形状与
 * core.buildRangeSlot 合成 slot 的方式一致（{...原 slot, start/end/time/
 * duration/courts 按段重算，uid 用 monitor enrichSlots 同式、ucode 用
 * core.buildUcode}），保证余段与扫描 slot 共用同一套标识规则——调用方把
 * 它登记进 monitor 的 ephemeralSlots 后，按钮点击走既有 /api/slot 反查即可
 * 预约。余段只供推送让用户点选，绝不自动下单。
 * 返回 [] 的情形：窗口不可解析、无选中格、选中格跨多个面（跨面拼接的
 * 部分覆盖无法表达为同面余段，维持纯失败文案）。
 */
function buildRemainderSlots(slotData, selectedCells, platformConfig) {
  const startH = toHHMM(slotData && slotData.start)
  const endH = toHHMM(slotData && slotData.end)
  if (!Number.isFinite(startH) || !Number.isFinite(endH) || endH <= startH) return []
  if (!Array.isArray(selectedCells) || selectedCells.length === 0) return []
  const letters = new Set(selectedCells.map(c => c && c.letter).filter(Boolean))
  if (letters.size > 1) return []
  const ivs = selectedCells
    .map(c => [Number(c && c.from), Number(c && c.to)])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .map(([a, b]) => [Math.max(a, startH), Math.min(b, endH)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0])
  const merged = []
  for (const [a, b] of ivs) {
    const last = merged[merged.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  // 逐小时切最大连续段（覆盖口径与 selectionCoverage 完全一致）
  const runs = []
  for (let h = startH; h < endH; h += 100) {
    if (!merged.some(([a, b]) => a <= h && b >= h + 100)) continue
    const last = runs[runs.length - 1]
    if (last && last[1] === h) last[1] = h + 100
    else runs.push([h, h + 100])
  }
  const letter = courtLetter(slotData.court)
  return runs.map(([a, b]) => {
    const start = hhmmToTimeStr(a)
    const end = hhmmToTimeStr(b)
    const time = `${start}-${end}`
    const hours = (b - a) / 100
    const dateDisplay = formatDateDisplayFromIso(slotData.date) || slotData.dateDisplay || ''
    return {
      ...slotData,
      start,
      end,
      time,
      duration: hours * 60,
      courts: letter ? `${hours}${letter}` : slotData.courts,
      dateDisplay,
      uid: `${slotData.place}_${slotData.court}_${slotData.date}_${time}`,
      ucode: core.buildUcode({ ...slotData, time, dateDisplay }, platformConfig)
    }
  })
}

/**
 * 日常预订分段计时汇总行（纯函数，可单测）：seg 各段为毫秒（null/非数
 * = 未达，显示 -），totalMs 为全链总耗时，failLabel 为失败段名（成功
 * 传 null）。一行短日志，用户口径「尽可能短和易读」：
 *   [edogawa] [日常] 计时 导航8.2 登录1.3 选时2.1 校验0.0 验证1.0 提交0.9 总13.5
 * 失败时尾部带「失败@段名」。seg.navFallback 为真时导航段数字后加 *
 * （如 导航12.2*），表示这单导航走了整期回退（单日查询没拿到时间页）。
 */
function formatDailyTimingLine(seg, totalMs, failLabel) {
  const f = v => (v == null || !Number.isFinite(v) ? '-' : (v / 1000).toFixed(1))
  const s = seg || {}
  let line = `[edogawa] [日常] 计时 导航${f(s.nav)}${s.navFallback ? '*' : ''} 登录${f(s.login)} 选时${f(s.hop)} 校验${f(s.coverage)} 验证${f(s.validate)} 提交${f(s.next)} 总${f(totalMs)}`
  if (failLabel) line += ` 失败@${failLabel}`
  return line
}

/**
 * 日常预订浏览器回退计时行（纯函数，可单测）：API 路径技术失败回退
 * 浏览器流程后打一行——浏览器段耗时 + 本单总耗时（API 段的分段数据
 * 在其自身的计时行里）。
 */
function formatDailyFallbackLine(browserMs, totalMs) {
  const f = v => (v == null || !Number.isFinite(v) ? '-' : (v / 1000).toFixed(1))
  return `[edogawa] [日常] 计时 回退浏览器${f(browserMs)} 总${f(totalMs)}`
}

/**
 * 日常预订 API 路径（2026-12-02，用户拍板日常预订也切 API）：游客导航 →
 * 同一 cookie jar 上 HTTP 登录 → postTimeNext → 选格覆盖校验 →
 * submitViaApi。成功不抓完成页费用（fee=null，用户口径：为一个金额多发
 * 请求不值，金额靠官网预约同步 30 分钟内对账，与放号 HTTP 形态一致）。
 * 导航与登录共用一个 jar 是刻意的：SelectDays 的选择状态绑在 session
 * cookie 上，与浏览器流程「同 context 里 Next 后才登录」的会话演进完全
 * 等价（登录只往 jar 里加认证 cookie，不换 session）；若先用 loginViaHttp
 * 另起 jar 再拿游客 jar 的 timeUrl，选择状态大概率丢失。
 * 登录用完即弃：client/jar 只是本函数的局部变量，返回后即被回收，
 * 不建任何常驻会话；日常扫描仍走游客流程，不经过这里。
 * 返回三态（不抛异常）：
 *   { outcome:'final', result }   —— 已有定论（成功 / 导航确定性失败 /
 *                                    官网业务拒绝），result 与 bookSlot
 *                                    既有返回形状一致；
 *   { outcome:'technical', reason } —— 技术失败，调用方回退浏览器流程。
 * 业务拒绝的 result.message 不含 timeout/5xx/ECONN 等词，不会命中
 * booking-service 预订池的 RETRYABLE_BOOKING_MESSAGE（业务失败不重试，
 * 与现状语义一致）。
 */
async function bookSlotViaApi(adapter, slotData, platformConfig, scanDays, startOffset, deps = {}) {
  const baseUrl = adapter._baseUrl
  const createClient = deps.createHttpClient || createHttpClient
  const doLogin = deps.performLogin || performLogin
  const doResolve = deps.resolveDailyTimeUrl || resolveDailyTimeUrl
  const doPostTimeNext = deps.postTimeNext || postTimeNext
  const doSubmit = deps.submitViaApi || submitViaApi
  const client = createClient(baseUrl)
  const req = client.req

  // 分段计时（毫秒）：每单结束打一行 [日常] 计时 汇总（成功/失败都打，
  // 失败带失败段名）——纯打点，不改变任何判定与请求行为。
  const timingStartedAt = Date.now()
  const seg = { nav: null, navFallback: false, login: null, hop: null, coverage: null, validate: null, next: null }
  const logTiming = failLabel => console.log(formatDailyTimingLine(seg, Date.now() - timingStartedAt, failLabel))

  // 1. 游客态导航拿时间页地址（确定性失败直接成定论，与原流程一致）
  let nav
  const navStartedAt = Date.now()
  try {
    nav = await doResolve(req, slotData, scanDays, startOffset)
  } catch (e) {
    seg.nav = Date.now() - navStartedAt
    logTiming('导航')
    return { outcome: 'technical', reason: `导航异常: ${e.message}` }
  }
  seg.nav = Date.now() - navStartedAt
  seg.navFallback = !!(nav && nav.fellBack)
  if (!nav.ok) {
    logTiming('导航')
    return { outcome: 'final', result: { success: false, message: nav.message } }
  }

  // 2. 同一 jar 上 HTTP 登录（失败一律技术失败 → 回退浏览器，浏览器流程
  //    自带 Next 后登录，能绕开 HTTP 登录自身的偶发问题）
  const loginStartedAt = Date.now()
  const login = await doLogin(client, process.env.EDOGAWA_USER_ID, process.env.EDOGAWA_PASSWORD)
  seg.login = Date.now() - loginStartedAt
  if (!login.ok) {
    logTiming('登录')
    return { outcome: 'technical', reason: `HTTP 登录未成功（${login.stage}/${login.kind}: ${login.message}）` }
  }

  // 3. 时间页跳（任一 stage 失败都是技术失败 → 回退浏览器重走全流程）
  const hopStartedAt = Date.now()
  const hop = await doPostTimeNext({ req, timeUrl: nav.timeUrl, slot: slotData })
  seg.hop = Date.now() - hopStartedAt
  if (!hop.ok) {
    logTiming('选时')
    return { outcome: 'technical', reason: `API 时间页跳未成功（${hop.stage}: ${hop.message}）` }
  }

  // 3.5 选格覆盖校验（2026-12-02 实测教训：请求 3h、其中 1 格已被占，
  //     无序列 slot 的「窗口内全选」只订到 2h 却按 3h 报了成功）：实际
  //     选中格未完整覆盖请求窗口 → 定论失败，不提交、不回退浏览器
  //     （浏览器 selectTimeCells 是同一套选格逻辑，回退只会照样少订；
  //     语义同放号路径 kind:'select' 的「选不全不硬订」）。校验零额外
  //     请求：只比对 hop.meta.selectedCells 与请求窗口两个现成数据。
  const coverageStartedAt = Date.now()
  const coverage = selectionCoverage(slotData, hop.meta && hop.meta.selectedCells)
  seg.coverage = Date.now() - coverageStartedAt
  if (coverage && !coverage.complete) {
    // 余段（用户 2026-12-02 要求）：还能订的连续段随失败结果带回，调用方
    // 登记后带预约按钮推给用户点选（只推不自动订）；0 格/跨面时为空，不挂。
    const remainders = buildRemainderSlots(slotData, hop.meta && hop.meta.selectedCells, platformConfig)
    console.log(`[edogawa] 日常预订选格覆盖不完整，不提交（${slotData.place} ${slotData.date} ${slotData.time}，可订 ${coverage.covered}/${coverage.total} 格，余段 ${remainders.length} 段）`)
    logTiming('校验')
    return {
      outcome: 'final',
      result: {
        success: false,
        message: `窗口内部分时段已被占用（可订 ${coverage.covered}/${coverage.total} 格），未提交`,
        ...(remainders.length > 0 ? { remainders } : {})
      }
    }
  }

  // 4. 详情页直提：成功成定论；Next 阶段业务拒绝成定论（不回退，与
  //    放号路径 PR #23 同一规则）；其余（harvest/Validate/技术性 Next）
  //    回退浏览器——失败时未产生提交，浏览器流程从头走不会重复预订
  //    （若 Next 实际已成功但结果不明，时段已被本单占住，浏览器流程会
  //    在选格阶段以「已被预约」收场，不会双订；与 bookOneBatch 的既有
  //    口径一致，最终由官网预约同步对账）。
  const api = await doSubmit({ req, html: hop.html, platformConfig, dryRun: !!platformConfig.RELEASE_DRY_RUN })
  // Validate/Next 两段由 submitViaApi 内部计时随返回值带出（timings）
  if (api.timings) {
    seg.validate = api.timings.validateMs
    seg.next = api.timings.nextMs
  }
  if (api.ok) {
    console.log(`[edogawa] 日常预订 API 全链成功: ${slotData.place} ${slotData.date} ${slotData.time}`)
    logTiming(null)
    return {
      outcome: 'final',
      result: { success: true, message: `已提交预约: ${slotData.place} ${slotData.date} ${slotData.time}`, fee: null }
    }
  }
  if (api.kind === 'dry-run') {
    logTiming(null)
    return { outcome: 'final', result: { success: false, dryRun: true, message: `演练未提交: ${slotData.place} ${slotData.date} ${slotData.time}` } }
  }
  if (api.kind === 'business') {
    console.log(`[edogawa] 日常预订 API 直提被官网业务拒绝，不回退浏览器（${slotData.place} ${slotData.date} ${slotData.time}）: ${api.message}`)
    logTiming('提交')
    return { outcome: 'final', result: { success: false, message: `官网业务拒绝: ${api.message}` } }
  }
  logTiming(api.stage === 'validate' ? '验证' : '提交')
  if (platformConfig.RELEASE_DRY_RUN) {
    return { outcome: 'final', result: { success: false, dryRun: false, kind: 'technical', message: `演练失败（API 直提未成功 ${api.stage}: ${api.message}）` } }
  }
  return { outcome: 'technical', reason: `API 直提未成功（${api.stage}: ${api.message}）` }
}

/**
 * 执行预约（日常路径）：API 优先，技术失败回退浏览器流程。
 * @param {EdogawaAdapter} adapter - 平台适配器（提供 _baseUrl）
 * @param {Object} slotData - { place, court, date, start, end, time, ... }
 * @param {Object} platformConfig - 平台配置（SCAN_DAYS / BOOK_*）
 * @returns {Promise<{success: boolean, message: string, fee?: Object|null}>}
 *   返回形状与原浏览器流程一致，booking-service 预订池的重试语义
 *   （网络类 message 才重试、业务失败不重试）不变。
 */
async function bookSlot(adapter, slotData, platformConfig, deps = {}) {
  const baseUrl = adapter._baseUrl
  if (!baseUrl) return { success: false, message: 'EDOGAWA_BASE_URL 未配置' }
  if (!process.env.EDOGAWA_USER_ID || !process.env.EDOGAWA_PASSWORD) {
    return { success: false, message: 'EDOGAWA_USER_ID / EDOGAWA_PASSWORD 未配置' }
  }
  setHumanPauseRange(platformConfig.HUMAN_DELAY_MIN, platformConfig.HUMAN_DELAY_MAX, platformConfig.HUMAN_INPUT_EXTRA_MS)
  const startOffset = Number(platformConfig.SCAN_START_OFFSET) > 0 ? Number(platformConfig.SCAN_START_OFFSET) : 2
  let scanDays = Number(platformConfig.SCAN_DAYS) > 0 ? Number(platformConfig.SCAN_DAYS) : 14
  if (platformConfig.SCAN_UNTIL_NEXT_MONTH_END) {
    scanDays = daysToEndOfNextMonth(addDaysJst(todayJst(), startOffset))
  }

  const viaApi = deps.bookSlotViaApi || bookSlotViaApi
  const viaBrowser = deps.bookSlotViaBrowser || bookSlotViaBrowser
  const bookStartedAt = Date.now()
  let apiOutcome = null
  try {
    apiOutcome = await viaApi(adapter, slotData, platformConfig, scanDays, startOffset)
  } catch (e) {
    apiOutcome = { outcome: 'technical', reason: `API 路径异常: ${e.message}` }
  }
  if (apiOutcome && apiOutcome.outcome === 'final') return apiOutcome.result
  console.log(`[edogawa] 日常预订 API 路径未成功（${apiOutcome ? apiOutcome.reason : '未知原因'}），回退浏览器流程`)
  const browserStartedAt = Date.now()
  const browserResult = await viaBrowser(adapter, slotData, platformConfig, scanDays, startOffset)
  console.log(formatDailyFallbackLine(Date.now() - browserStartedAt, Date.now() - bookStartedAt))
  return browserResult
}

/**
 * 日常预订浏览器流程（原 bookSlot 实现，行为不变）：开浏览器 → 导航 →
 * 打开时间页勾选 → 次へ進む →（登录）→ 填表 → 提交。
 * 导航段与 API 路径共用 resolveDailyTimeUrl（同一 req 语义，文案一致）。
 */
async function bookSlotViaBrowser(adapter, slotData, platformConfig, scanDays, startOffset) {
  const baseUrl = adapter._baseUrl
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  const label = `edogawa-${slotData.place}-${slotData.date}-${slotData.time || ''}`
  let page = null
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT })
    const req = createReq(context, baseUrl)
    page = await context.newPage()

    // 1. 导航到时间页（与 API 路径共用同一导航实现）
    const navRes = await resolveDailyTimeUrl(req, slotData, scanDays, startOffset)
    if (!navRes.ok) return { success: false, message: navRes.message }
    const timeUrl = navRes.timeUrl

    // 2. 打开时间页
    await page.goto(baseUrl + timeUrl, { waitUntil: 'networkidle' })
    await page.waitForTimeout(1000)

    // 3. 勾选目标时段
    const sel = await selectTimeCells(page, slotData)
    const missingSegs = mergeSegments(sel.missing.map(m => ({ letter: m.letter, from: m.hour, to: m.hour + 100 })))
    const remainSegs = mergeSegments(sel.selectedCells)
    if (!sel.ok) {
      // 一个时段都没勾上：若是拼接序列，说明期望的全部时段都已没了
      if (sel.expectedCount > 0) {
        return { success: false, message: `预约失败（场地/时间已变）: ${segmentsText(missingSegs)} 已被预约` }
      }
      return { success: false, message: sel.reason || '未找到匹配的空闲时段' }
    }
    // 拼接序列必须完整勾选，避免只约到部分场地；不匹配时明确提示哪些面/时段没了、还剩哪些
    if (sel.expectedCount > 0 && sel.selected !== sel.expectedCount) {
      const gone = segmentsText(missingSegs)
      const remain = segmentsText(remainSegs)
      return { success: false, message: `预约失败（场地/时间已变）: ${gone} 已被预约；剩余可约 ${remain}` }
    }
    console.log(`[edogawa] 勾选 ${sel.selected} 个时段: ${sel.log.join('; ')}`)

    // 4. 次へ進む → 若需登录则登录
    await clickNext(page)
    if (page.url().includes('Login')) {
      await handleLogin(page)
    }

    // 5. 申请明细
    await fillApplyDetail(page, platformConfig)
    const fee = await extractFee(page)

    // 6. 提交（含确认弹窗）
    const result = await submitApply(page)
    if (!result.ok) {
      await captureFailureEvidence(page, label)
      return { success: false, message: result.message }
    }

    console.log(`[edogawa] 预约成功: ${slotData.place} ${slotData.date} ${slotData.time}`, fee ? `费用 ${fee.total ?? '-'}円` : '')
    return { success: true, message: `已提交预约: ${slotData.place} ${slotData.date} ${slotData.time}`, fee }
  } catch (e) {
    await captureFailureEvidence(page, label)
    console.log(`[edogawa] 预约失败:`, e.message)
    return { success: false, message: e.message }
  } finally {
    await browser.close()
  }
}

// ============================================================================
// 放号窗口预热（ADDITIVE：常规路径 bookSlot 一行不动）
// 仅在放号日 11:45 由 booking-service /api/book/prepare 触发：单会话先登录，
// 常驻首个目标的时间选择页（AvailabilityCheckApplySelectTime）；无目标或
// 时间页不可达时退回常驻 Home。12:00 开抢时在该唯一会话内按优先级逐个抢
// （每批一个时段，一次申请只约一个）。日常扫描仍走 bookSlot 的游客流程，
// 不带 token。单点登录限制：同一账号只能有一个会话，多浏览器会互相顶掉，
// 所以只常驻一个。会话在整轮抢场期间一直保留（约完一个不销毁，有未约
// 目标就继续约），整轮结束或约 12:15 后才销毁。
// ============================================================================

// 一个申请里最多同时约的时段数（同设施同日）。一次申请只约一个时段：
// 站点申请是全有全无——两个时段拼进一次申请，一个被抢整单作废，
// 等回头补约另一个也可能没了；一个一个约，失败只损失当前这一个。
// 目标规则（autoPickTargets）每天最多两个（一个 3–4 小时档，或两个 2 小时段），
// 各自单独一次申请；改这个常量即可调整。
const BATCH_SLOTS_PER_APPLICATION = 1

/**
 * 预热准备（HTTP 形态）：纯接口登录建立会话，不打开浏览器。
 * 成功返回与浏览器形态同形状的 prepared（另加 httpSession 标记）：
 *   - API 链直接吃 httpSession.req（与 createReq 同形状）；
 *   - 「常驻时间页」退化为只取址：用 HTTP 把首个目标的时间页地址先
 *     拿到（timeUrl/parkedTarget 语义与浏览器形态一致，第一批可直用）；
 *   - 停靠保活由 booking-service 的 parked-session 管理器驱动：它对 entry.page
 *     调 reload()、对 entry.browser 调 close()。这里给两个薄垫片——
 *     page.reload → session.keepAlive()（轻量 GET Home，掉线自动重登）、
 *     browser.close → session.close()。垫片 page 绝不会被当作真实页面
 *     驱动：bookBatchesWithPreparedSession 按 httpSession 标记分流，
 *     需要 UI 回退时才临时拉起真浏览器（见该函数 ensurePage）。
 * 任何失败（含异常）都返回 null，由 prepareSession 回退浏览器路径。
 */
async function prepareHttpSession(adapter, platformConfig, firstSlot, pauseRange) {
  const baseUrl = adapter._baseUrl
  try {
    const login = await loginViaHttp(baseUrl, {
      userId: process.env.EDOGAWA_USER_ID,
      password: process.env.EDOGAWA_PASSWORD
    })
    if (!login.ok) {
      console.log(`[edogawa] 预热：HTTP 登录未成功（${login.stage}/${login.kind}: ${login.message}），回退浏览器登录`)
      return null
    }
    const session = login.session
    const homeUrl = `${baseUrl}/user/Home`
    const deadlineMs = getGrabDeadlineMs(platformConfig)
    let timeUrl = null
    let parkedTarget = null
    if (firstSlot && firstSlot.place && firstSlot.date) {
      try {
        timeUrl = await getBatchTimePageUrl(session.req, adapter, [firstSlot], platformConfig)
        parkedTarget = { place: firstSlot.place, date: String(firstSlot.date).slice(0, 10) }
        console.log(`[edogawa] 预热完成（HTTP 会话）：已登录，首个目标时间页已取址（${parkedTarget.place} ${parkedTarget.date}，循环截止 ${new Date(deadlineMs).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST）`)
      } catch (e) {
        console.log(`[edogawa] 预热（HTTP 会话）：取首个目标时间页失败（${e.message}），抢场时按批次现取`)
        timeUrl = null
        parkedTarget = null
      }
    } else {
      console.log(`[edogawa] 预热完成（HTTP 会话）：已登录（无首个目标，循环截止 ${new Date(deadlineMs).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST）`)
    }
    const pageShim = { reload: async () => { await session.keepAlive() } }
    const browserShim = { close: async () => { session.close() } }
    return {
      success: true,
      httpSession: session,
      browser: browserShim,
      context: null,
      page: pageShim,
      homeUrl,
      timeUrl,
      parkedTarget,
      deadlineMs,
      loginVerified: true,
      preparedAt: Date.now(),
      pauseRange
    }
  } catch (e) {
    console.log(`[edogawa] 预热：HTTP 会话准备异常（${e.message}），回退浏览器登录`)
    return null
  }
}

/**
 * 预热准备：登录-first，返回常驻的唯一登录会话（不关闭浏览器）。
 * 有首个目标时：登录后现取该目标的时间页地址，停在时间选择页上
 * （12:00 第一批直接在该页选时段，不用再跑导航链）；无目标或时间页
 * 不可达时退回常驻 Home（预热仍算成功，抢场时按批次现取时间页）。
 * 失败时关闭浏览器并返回原因。
 */
async function prepareSession(adapter, platformConfig, firstSlot) {
  const baseUrl = adapter._baseUrl
  if (!baseUrl) return { success: false, message: 'EDOGAWA_BASE_URL 未配置' }
  if (!process.env.EDOGAWA_USER_ID || !process.env.EDOGAWA_PASSWORD) {
    return { success: false, message: 'EDOGAWA_USER_ID / EDOGAWA_PASSWORD 未配置' }
  }
  setHumanPauseRange(platformConfig.HUMAN_DELAY_MIN, platformConfig.HUMAN_DELAY_MAX, platformConfig.HUMAN_INPUT_EXTRA_MS)
  // 记下本次设定的停顿区间，供抢场循环结束时恢复（抢场时临时置 0）
  const pauseRange = { min: platformConfig.HUMAN_DELAY_MIN, max: platformConfig.HUMAN_DELAY_MAX, extra: platformConfig.HUMAN_INPUT_EXTRA_MS }
  // 纯 HTTP 登录优先（2026-12-02）：登录本身是站点 Vue 应用的一次
  // axios POST（见 http-login.js），能用接口建立会话就不开浏览器；
  // HTTP 登录未成功才回退下面的浏览器 loginFirst（行为与此前一致）。
  const httpPrepared = await prepareHttpSession(adapter, platformConfig, firstSlot, pauseRange)
  if (httpPrepared) return httpPrepared
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT })
    const page = await context.newPage()
    // 先登录（预热专属；常规路径仍在 Next 后登录）
    const loginVerified = await loginFirst(page, baseUrl)
    const homeUrl = `${baseUrl}/user/Home`
    const deadlineMs = getGrabDeadlineMs(platformConfig)
    // 停在首个目标的时间选择页上（12:00 第一批直接开抢）；失败则退回 Home
    let timeUrl = null
    let parkedTarget = null
    if (firstSlot && firstSlot.place && firstSlot.date) {
      try {
        const req = createReq(context, baseUrl)
        timeUrl = await getBatchTimePageUrl(req, adapter, [firstSlot], platformConfig)
        await page.goto(timeUrl, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('.fixed-bottom ul.buttons button[class*="btn-primary"]', { state: 'attached', timeout: 20000 })
        parkedTarget = { place: firstSlot.place, date: String(firstSlot.date).slice(0, 10) }
        console.log(`[edogawa] 预热完成：单会话已登录并常驻时间选择页（${parkedTarget.place} ${parkedTarget.date}，登录${loginVerified ? '已确认' : '未确认'}，循环截止 ${new Date(deadlineMs).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST）`)
      } catch (e) {
        console.log(`[edogawa] 预热：时间选择页停放失败（${e.message}），退回常驻 Home`)
        timeUrl = null
        parkedTarget = null
        await page.goto(homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
      }
    } else {
      console.log(`[edogawa] 预热完成：单会话已登录并常驻 Home（无首个目标，登录${loginVerified ? '已确认' : '未确认'}，循环截止 ${new Date(deadlineMs).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST）`)
    }
    return { success: true, browser, context, page, homeUrl, timeUrl, parkedTarget, deadlineMs, loginVerified, preparedAt: Date.now(), pauseRange }
  } catch (e) {
    await browser.close().catch(() => {})
    console.log(`[edogawa] 预热失败:`, e.message)
    return { success: false, message: e.message }
  }
}

// 把锁定目标按（设施，日期）分组，每组按开始时间先后切成每批最多
// BATCH_SLOTS_PER_APPLICATION（=1，即每批一个时段，一次申请只约一个）
// 个的申请批次。组的出现顺序 = 目标在输入列表里的
// 首次出现顺序（monitor 已按优先级排好：周末/祝日优先、其次平日 19 点），
// 所以批次天然按优先级先后；组内按开始时间升序。
function groupSlotsIntoBatches(slots, batchSize = BATCH_SLOTS_PER_APPLICATION) {
  const groups = new Map()
  for (const s of slots) {
    const key = `${s.place || ''}|${String(s.date || '').slice(0, 10)}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(s)
  }
  const batches = []
  for (const list of groups.values()) {
    const sorted = list.slice().sort((a, b) => {
      const ta = toHHMM(a.start)
      const tb = toHHMM(b.start)
      const na = Number.isNaN(ta) ? -1 : ta
      const nb = Number.isNaN(tb) ? -1 : tb
      if (na !== nb) return na - nb
      const ca = `${a.court || ''}|${a.uid || ''}`
      const cb = `${b.court || ''}|${b.uid || ''}`
      return ca < cb ? -1 : ca > cb ? 1 : 0
    })
    for (let i = 0; i < sorted.length; i += batchSize) {
      batches.push(sorted.slice(i, i + batchSize))
    }
  }
  return batches
}

// 为一个批次（一个时段，一次申请）取时间页地址。
// 查询只查当天（单日查询 DisplayTerm=1日），不查整月：响应和 Next 模型
// 都小得多，抢场更快。路径分两档：
//   1) 直接进日期选择页：GET /user/AvailabilityCheckApplySelectDays →
//      单日查询 → Next。预约完成后站点可能挡回该页（“Homeに戻り”），此时走 2)；
//   2) 完整导航链：navigateToMonth（Home → 设施选择 → 日期选择）→
//      单日查询 → Next；单日查询无结果时再回退到整期查询（防 DisplayTerm=1
//      不被站点接受）。
// 失败时抛错（由调用方按“尚未开放/已约满”分类处理）。
async function getBatchTimePageUrl(req, adapter, batch, platformConfig) {
  const baseUrl = adapter._baseUrl
  const place = batch[0].place
  const dateKey = String(batch[0].date || '').slice(0, 10)
  const toUrl = timePath => baseUrl + (timePath.startsWith('.') ? '/user/' + timePath.slice(2) : timePath)

  // 从一批次的 some cells 里找目标时段对应的 cell（同一对象去重）
  const collectCells = month => {
    const seen = new Set()
    const out = []
    for (const slot of batch) {
      let cells = findSomeCells(month, slot)
      if (cells.length === 0) {
        const legacy = findSomeCell(month, slot)
        if (legacy) cells = [legacy]
      }
      for (const c of cells) {
        if (!seen.has(c.cell)) { seen.add(c.cell); out.push(c) }
      }
    }
    return out.slice(0, 10)
  }

  // 1) 直接进日期选择页（跳过设施选择；预约完成后可能被挡回）
  try {
    const res = await req('/user/AvailabilityCheckApplySelectDays')
    const html = await res.text()
    if (!isSelectDaysPage(html)) throw new Error('直接进日期选择页被拒（Homeに戻り），走完整导航')
    const token3 = extractToken(html)
    const formFields = extractInputs(html)
    const month = await querySingleDay(req, formFields, token3, dateKey)
    const someCells = collectCells(month)
    if (someCells.length === 0) throw new Error('单日查询无结果，走完整导航确认')
    const timePath = await nextToTimePage(req, month, someCells, formFields, token3, dateKey, SINGLE_DAY_TERM)
    console.log(`[edogawa] 时间页（直接单日查询）: ${place} ${dateKey}`)
    return toUrl(timePath)
  } catch (e) {
    console.log(`[edogawa] 直接单日查询失败（${e.message}），走完整导航链`)
  }

  // 2) 完整导航链：Home → 设施选择 → 日期选择，再单日查询
  const startOffset = Number(platformConfig.SCAN_START_OFFSET) > 0 ? Number(platformConfig.SCAN_START_OFFSET) : 2
  let scanDays = Number(platformConfig.SCAN_DAYS) > 0 ? Number(platformConfig.SCAN_DAYS) : 14
  if (platformConfig.SCAN_UNTIL_NEXT_MONTH_END) {
    scanDays = daysToEndOfNextMonth(addDaysJst(todayJst(), startOffset))
  }
  const nav = await navigateToMonth(req, [place], scanDays, startOffset)
  if (!nav) throw new Error(`导航失败，设施 ${place} 不可用或站点变动`)
  const { formFields, token3, periods } = nav
  const period = periods.find(p => p.startDate <= dateKey && dateKey <= p.endDate)
  if (!period) throw new Error(`未找到 ${place} ${dateKey} 的空位（目标日期在扫描窗口外）`)
  // 先单日查询；无结果时回退到整期查询（防 DisplayTerm=1 不被站点接受）
  let month = await querySingleDay(req, formFields, token3, dateKey)
  let startDate = dateKey
  let displayTerm = SINGLE_DAY_TERM
  let someCells = collectCells(month)
  if (someCells.length === 0) {
    console.log(`[edogawa] 单日查询无结果，回退到整期查询（${period.startDate}，DisplayTerm=${period.displayTerm}）`)
    month = await queryMonth(req, formFields, token3, period.startDate, period.displayTerm)
    startDate = period.startDate
    displayTerm = period.displayTerm
    someCells = collectCells(month)
  }
  if (someCells.length === 0) throw new Error(`未找到 ${place} ${dateKey} 的空位（可能已被预约）`)
  const timePath = await nextToTimePage(req, month, someCells, formFields, token3, startDate, displayTerm)
  console.log(`[edogawa] 时间页（完整导航链，${displayTerm === SINGLE_DAY_TERM ? '单日查询' : '整期查询'}）: ${place} ${dateKey}`)
  return toUrl(timePath)
}

// 预热专属：关闭站点弹出的错误弹窗（放号窗口专用）。
// 站点在放号时刻前用弹窗拒绝 Next（实测：エラー「予約申込期間外のため、申込できません。」），
// 弹窗不关闭会一直盖在时间页上，挡住后续的选时段/点击，循环原地打转。
// 每次重试前先关掉它；没有弹窗时直接返回 false，不报错、不等待。
// 选择器沿用 submitApply 的 .modal-dialog 约定；按钮限定在弹窗内，避免误点
// 时间页上的「施設一覧を閉じる」。只认错误类弹窗（isErrorLike），确认类
// 弹窗（如 はい）不动。弹窗文案记入日志，用于区分「尚未开放」和其他失败。
async function dismissErrorModal(page, attempt) {
  try {
    const modal = page.locator('.modal-dialog')
    if (await modal.count() === 0) return false
    const first = modal.first()
    if (!(await first.isVisible().catch(() => false))) return false
    const text = (await first.innerText().catch(() => '')).trim()
    if (!text || !isErrorLike(text)) return false
    const closeBtn = first.locator('button:has-text("閉じる")')
    if (await closeBtn.count() === 0) {
      console.log(`[edogawa] 预热循环 #${attempt}：发现错误弹窗但无 閉じる 按钮（${text.slice(0, 120)}），无法关闭，继续重试`)
      return false
    }
    let clicked = false
    try {
      await closeBtn.first().click({ timeout: 5000 })
      clicked = true
    } catch { clicked = false }
    if (!clicked) {
      console.log(`[edogawa] 预热循环 #${attempt}：点击 閉じる 失败（${text.slice(0, 120)}），继续重试`)
      return false
    }
    // 快路径：不等固定 1s；弹窗消失即继续（3s 上限；未消失也继续，下一步会处理）
    await waitForCondition(page, async () => (await modal.count()) === 0 || !(await first.isVisible().catch(() => false)), 3000)
    console.log(`[edogawa] 预热循环 #${attempt}：已关闭错误弹窗（${text.slice(0, 120)}），2 秒后重试`)
    return true
  } catch (e) {
    console.log(`[edogawa] 预热循环 #${attempt}：关闭错误弹窗失败（${e.message}），继续重试`)
    return false
  }
}

/**
 * 预热抢场（单会话顺序抢，放号窗口专用）：用常驻的唯一登录会话，按优先级
 * 顺序逐个抢。批次由 groupSlotsIntoBatches 划分（每批一个时段，一次申请
 * 只约一个，失败不连累其它目标）。每批：HTTP 链路取时间页 → 跳转 → 勾选 →
 * Next → 填表 → 提交。
 * 一批失败记日志并继续下一批，绝不让一批失败拦住整轮。整轮截止时间为
 * prepared.deadlineMs（OPEN_AT+30 分钟，12:00 开抢 → 12:30）；到点后剩余批次
 * 记为“已到截止时间，未开抢”。本路径不做任何登录处理（已登录）；
 * submitApply 用 skipLoginCheck 且只认完成文案，避免登录页跳转被误判为成功。
 * 快路径（本函数只走预热抢场）：人效停顿置 0，步骤间只等条件成立
 * （clickNext/submitApply 的 fast 选项、时间页按钮出现即继续），不等固定时长；
 * 循环结束恢复预热时设定的停顿区间。2 秒重试间隔保留（等开门的轮询节拍）。
 * 返回 { success（至少一个时段成功）, results: [{ slot, success, message, fee }], message }。
 * 注意：同一申请的费用合计只记在该批第一个约到的时段上，避免汇总时重复计算。
 * opts.serveInsert（PR #51）：每批之间调用一次的插入服务钩子——入参是
 * bookWithSession（用当前会话订一笔单条），返回 { uid, success, message,
 * fee } 或 null（无排队单条）；钩子抛错不中断整轮。
 */
async function bookBatchesWithPreparedSession(adapter, prepared, slots, platformConfig, opts = {}) {
  const { homeUrl, deadlineMs, timeUrl: preparedTimeUrl, parkedTarget } = prepared
  const deadline = deadlineMs || (Date.now() + 10 * 60 * 1000)
  const openMs = getReleaseOpenMs(platformConfig)
  const batches = groupSlotsIntoBatches(slots)
  const results = []
  // 两种会话形态：
  //   浏览器形态（prepared.page 为真实页面）：与此前一致，req 来自浏览器 context。
  //   HTTP 形态（prepared.httpSession）：req 来自纯接口会话，page 初始为
  //   null；某批落到 UI 回退时才经 ensurePage 临时拉起浏览器并用同一账号
  //   loginFirst——注意单点登录，浏览器登录可能顶掉 HTTP 会话，所以拉起
  //   后本轮 req 换成浏览器 context 的 req（与浏览器同一会话），后续
  //   批次的 API 链与 UI 回退都继续用这套浏览器会话，不再回 HTTP 会话。
  const isHttp = !!prepared.httpSession
  // 里程碑逐目标短标签：短场馆名+面 月-日 时段（如「谷河内Ｂ面 01-15 12:00-14:00」）
  const msLabel = s => `${platformConfig?.PLACE_MAP?.[s.place]?.short || s.place}${s.court || ''} ${String(s.date || '').slice(5)} ${s.time || ''}`
  const grabStartedAt = Date.now()
  let deadlineHit = false
  let page = isHttp ? null : prepared.page
  let req = isHttp ? prepared.httpSession.req : createReq(prepared.context, adapter._baseUrl)
  let extraBrowser = null // HTTP 形态下中途拉起的浏览器，整轮结束时关闭
  let usedBrowserFallback = false // 本轮是否发生过 HTTP→浏览器切换（切换后原 HTTP 会话已被单点登录顶掉）
  const ensurePage = async () => {
    if (page) return { page, req }
    console.log('[edogawa] HTTP 会话：本批需要 UI 回退，临时拉起浏览器并登录')
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
    try {
      const context = await browser.newContext({ userAgent: USER_AGENT })
      const p = await context.newPage()
      await loginFirst(p, adapter._baseUrl)
      extraBrowser = browser
      usedBrowserFallback = true
      page = p
      req = createReq(context, adapter._baseUrl)
      return { page, req }
    } catch (e) {
      await browser.close().catch(() => {})
      throw e
    }
  }
  // PR #51 插入单条（开抢进行中用户手点的单条预约）：booking-service 经
  // opts.serveInsert 把队列交给本循环——每批之间取走一笔，用同一常驻会话
  // （当前 page/req，不新登录、不踢会话）按单批语义顺手订掉，结果由钩子
  // 回给挂起的 HTTP 请求。插入订成的 uid 记入 insertedBooked：批次轮到
  // 同一目标时跳过并记成功（monitor 侧按 PR #50 口径标「已订成」出名单，
  // 本层只负责在 results 里如实给成功，不重复下单）。
  // opts.bookBatchFn 仅供单测注入，生产不传（默认 bookOneBatch）。
  const bookBatchFn = opts.bookBatchFn || bookOneBatch
  const insertedBooked = new Map() // uid -> { message, fee }
  const bookWithSession = async (slot) => {
    const ir = await bookBatchFn(page, req, adapter, [slot], platformConfig, deadline, openMs, { ensurePage })
    const okIns = (ir.booked || []).some(x => x.uid === slot.uid)
    if (page) await page.goto(homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
    return { success: okIns, message: ir.message, fee: okIns ? (ir.fee || null) : null }
  }
  console.log(`[edogawa] 预热单会话顺序抢开始：${slots.length} 个目标 → ${batches.length} 批（每批最多 ${BATCH_SLOTS_PER_APPLICATION} 个），截止 ${new Date(deadline).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST`)
  try {
    // 快路径：抢场循环内人效停顿置 0（humanPause/humanPauseAfterInput 均为 0ms）
    setHumanPauseRange(0, 0, 0)
    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi]
      if (Date.now() >= deadline) {
        deadlineHit = true
        for (let bj = bi; bj < batches.length; bj++) {
          for (const s of batches[bj]) {
            // 已被插入单条订成的目标即使没轮到也记成功，不标未开抢
            if (insertedBooked.has(s.uid)) {
              const ins = insertedBooked.get(s.uid)
              results.push({ slot: s, success: true, message: ins.message, fee: ins.fee || null })
            } else {
              results.push({ slot: s, success: false, message: '已到截止时间，未开抢' })
            }
          }
        }
        break
      }
      const batchLabel = batch.map(s => `${s.place} ${s.date} ${s.time}`).join(' + ')
      console.log(`[edogawa] 预热批次 ${bi + 1}/${batches.length}：${batchLabel}`)
      // 第一批：若预热时已常驻在该批的时间选择页上，直接用该页（不重新导航）
      // HTTP 形态下 presetTimeUrl 只是预先取好的地址（无常驻页面），
      // bookOneBatch 的 API 链同样直用，语义一致。
      let batchOpts = { ensurePage }
      if (bi === 0 && preparedTimeUrl && parkedTarget
        && batch[0].place === parkedTarget.place
        && String(batch[0].date).slice(0, 10) === parkedTarget.date) {
        batchOpts = { ensurePage, presetTimeUrl: preparedTimeUrl }
      }
      const batchStartedAt = Date.now()
      if (batch.length === 1 && insertedBooked.has(batch[0].uid)) {
        // 该目标已被插入单条用同一会话订成：跳过、不重复下单，记成功
        // （monitor 侧按 PR #50 口径标「已订成」即时出名单，本层不重复处理）
        const s = batch[0]
        const ins = insertedBooked.get(s.uid)
        results.push({ slot: s, success: true, message: ins.message, fee: ins.fee || null })
        console.log(`[放号] 抢 ✓ ${msLabel(s)} 插入单条已订成`)
      } else {
        const r = await bookBatchFn(page, req, adapter, batch, platformConfig, deadline, openMs, batchOpts)
        const bookedUids = new Set((r.booked || []).map(s => s.uid))
        const droppedMap = new Map((r.dropped || []).map(d => [d.slot.uid, d.reason]))
        let feeGiven = false
        for (const s of batch) {
          if (bookedUids.has(s.uid)) {
            const fee = !feeGiven ? (r.fee || null) : null
            feeGiven = true
            results.push({ slot: s, success: true, message: r.message, fee })
            // 放号日里程碑（PR #30 打点，PR #31 短句）：逐目标一行结果（批内多目标共用本批耗时）
            console.log(`[放号] 抢 ✓ ${msLabel(s)} ${fmtDurationMs(Date.now() - batchStartedAt)}`)
          } else {
            const reason = droppedMap.get(s.uid) || r.message
            results.push({ slot: s, success: false, dryRun: !!r.dryRun, kind: r.kind || null, message: reason, fee: null })
            console.log(`[放号] 抢 ✗ ${msLabel(s)} ${reason} ${fmtDurationMs(Date.now() - batchStartedAt)}`)
          }
        }
      }
      // 回到 Home 再抢下一批：预约完成后站点不接受直接进设施选择页
      // （会报“Homeに戻り、登録した区分の対象施設を選択してください”），
      // 所以每批结束后都回 Home；下一批先试直接进日期选择页做单日查询，
      // 被拒时再从 Home 重走完整导航链（见 getBatchTimePageUrl）。
      // HTTP 形态且全程未拉起浏览器时 page 为 null，无页可回，跳过。
      if (page) await page.goto(homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
      // PR #51：批次间隙服务一笔排队中的插入单条（用同一常驻会话顺手订，
      // 不新登录）。只在截止前服务；没轮到的由 booking-service 在批次
      // 收尾时走日常路径订掉。插入成败不影响批次继续。
      if (typeof opts.serveInsert === 'function' && Date.now() < deadline) {
        try {
          const served = await opts.serveInsert(bookWithSession)
          if (served && served.success && served.uid) {
            insertedBooked.set(served.uid, { message: served.message, fee: served.fee || null })
          }
        } catch (e) {
          console.log(`[edogawa] 插入单条服务异常（不影响开抢）: ${e.message}`)
        }
      }
    }
  } catch (e) {
    console.log(`[edogawa] 预热顺序抢异常:`, e.message)
    // 已产生的 results 保留；未处理的批次补记失败（已被插入单条订成的
    // 仍记成功，官网已有其预约，不能报失败误导 monitor 出名单口径）
    const doneUids = new Set(results.map(r => r.slot.uid))
    for (const s of slots) {
      if (doneUids.has(s.uid)) continue
      if (insertedBooked.has(s.uid)) {
        const ins = insertedBooked.get(s.uid)
        results.push({ slot: s, success: true, message: ins.message, fee: ins.fee || null })
      } else {
        results.push({ slot: s, success: false, message: `顺序抢异常：${e.message}` })
      }
    }
  } finally {
    // 整轮收尾（PR #32）：默认不销毁停靠会话——teardownPreparedRun 把它
    // 还原到可复用状态，booking-service 继续保活到过期上限供下一波复用；
    // 仅浏览器回退切换路径按旧逻辑销毁并置 sessionDead。
    await teardownPreparedRun(prepared, { usedBrowserFallback, extraBrowser, page, homeUrl })
    // 恢复预热时设定的停顿区间，避免影响之后的常规预约
    if (prepared.pauseRange) {
      setHumanPauseRange(prepared.pauseRange.min, prepared.pauseRange.max, prepared.pauseRange.extra)
    }
  }
  const okCount = results.filter(r => r.success).length
  console.log(`[edogawa] 预热顺序抢结束：成功 ${okCount}/${slots.length} 个`)
  console.log(`[放号] 开抢 结束 成功${okCount} 失败${results.length - okCount} ${fmtDurationMs(Date.now() - grabStartedAt)}${deadlineHit ? ' 已到截止' : ''}`)
  return {
    success: okCount > 0,
    results,
    message: `单会话顺序抢：成功 ${okCount}/${slots.length} 个`,
    sessionReusable: !usedBrowserFallback
  }
}

/**
 * 预热抢场整轮收尾（PR #32 抽出便于单测）：决定停靠会话的去留。
 *   - 发生过 HTTP→浏览器切换（usedBrowserFallback）：单点登录下浏览器
 *     登录已顶掉原 HTTP 会话，按旧逻辑收尾——关掉中途拉起的浏览器与原
 *     会话，并置 prepared.sessionDead，booking-service 只清登记，下一波
 *     必须重新预热。
 *   - 其余情况（纯 HTTP / 纯浏览器跑完，含异常结束）：不关原会话。浏览
 *     器形态把页面停回 Home 待命（批次间状态不串扰，下一波借用时干净）；
 *     HTTP 形态 page 为 null，会话只有 cookie/req，无状态残留。
 */
async function teardownPreparedRun(prepared, { usedBrowserFallback, extraBrowser, page, homeUrl }) {
  if (extraBrowser) await extraBrowser.close().catch(() => {})
  if (usedBrowserFallback) {
    await prepared.browser?.close().catch(() => {})
    prepared.sessionDead = true
    return
  }
  if (page && homeUrl) {
    await page.goto(homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
  }
}

// 抢一批（一个时段，一次申请）。
// 流程：取时间页 → 勾选 → Next → 填表 → 提交。
// 一个时段勾不上时按“尚未开放/已约满”处理（放号时刻前 2 秒循环等开门，
// 时刻后即判失败、马上抢下一个，不在一个已被约满的时段上空转）。
// 时间页地址一批只取一次并复用（放号时刻前重取无意义，站点 gate 在时间页的 Next）。
// 快路径（本函数只走预热抢场）：步骤间不等固定时长，见 clickNext/submitApply 的 fast 选项。
// 返回 { success（至少约到一个）, message, fee, booked: [slot], dropped: [{ slot, reason }] }。
async function bookOneBatch(page, req, adapter, batch, platformConfig, deadline, openMs, opts = {}) {
  const batchLabel = batch.map(s => `${s.place} ${s.date} ${s.time}`).join(' + ')
  const label = `edogawa-prepared-batch-${batch[0].place}-${batch[0].date}`
  let attempt = 0
  let lastError = ''
  // opts.presetTimeUrl：预热时已常驻在该批的时间选择页上（第一批），直接用它
  let timeUrl = opts.presetTimeUrl || null
  // 会话形态兼容（HTTP 会话时 page 初始为 null）：API 链只用 curReq；
  // 落到浏览器链时经 opts.ensurePage 拉起真浏览器后把 curPage/curReq
  // 换成浏览器会话的（见 bookBatchesWithPreparedSession 的 ensurePage）。
  // 取证与重试等待在无页面时跳过/用定时器替代，不让形态差异打断批量。
  let curPage = page
  let curReq = req
  const evidence = async () => { if (curPage) await captureFailureEvidence(curPage, label) }
  const waitRetry = async () => {
    if (curPage) await curPage.waitForTimeout(2000)
    else await new Promise(r => setTimeout(r, 2000))
  }
  while (true) {
    attempt++
    if (Date.now() >= deadline) {
      return {
        success: false,
        message: `已到截止时间（${attempt - 1} 次尝试，未抢到${lastError ? '；最后一次：' + lastError : ''}）`,
        fee: null,
        booked: [],
        dropped: batch.map(s => ({ slot: s, reason: '已到截止时间，未开抢' }))
      }
    }
    try {
      // 放号前站点会用错误弹窗拒绝 Next（例：予約申込期間外のため、申込できません。）。
      // 弹窗不关闭会盖住时间页、挡住后续点击：每次重试前先关掉它（无弹窗时直接跳过）。
      // HTTP 会话尚无浏览器页面时无弹窗概念，跳过。
      if (curPage) await dismissErrorModal(curPage, attempt)
      if (!timeUrl) {
        timeUrl = await getBatchTimePageUrl(curReq, adapter, batch, platformConfig)
      } else if (attempt === 1) {
        console.log(`[edogawa] 预热批次 #${attempt}（${batchLabel}）：使用预热常驻的时间选择页`)
      }
      // 全接口链优先（2026-12-02 追加）：时间页→详情页一跳也走 HTTP
      // （postTimeNext：GET 时间页 → 收割选格 → POST SelectTime/Next →
      // GET 详情页），详情页提交走 submitViaApi({ html })。时间页与详情页
      // 是 2026-11-12 放号高压下最容易卡死的两页（整页加载/渲染/填表），
      // 接口链只传字段数据。任一步失败都落回下面的浏览器链（选格分类、
      // 尚未开放的 2 秒重试、UI 填表回退全部沿用既有逻辑），不中断批量。
      // 唯一例外：submitViaApi 在 Next 阶段被官网业务拒绝
      // （kind='business'）时不回退——同一申请走 UI 必然同拒，直接判
      // 该目标失败、换下一个（见下方分支与 api-submit 的分类注释）。
      // 批次恒为 1 个时段（BATCH_SLOTS_PER_APPLICATION=1）；多时段批次
      // 防御性地直接走浏览器链。
      if (batch.length === 1) {
        const slot = batch[0]
        const hop = await postTimeNext({ req: curReq, timeUrl, slot })
        if (hop.ok) {
          const api = await submitViaApi({ req: curReq, html: hop.html, platformConfig, dryRun: !!platformConfig.RELEASE_DRY_RUN })
          if (api.ok) {
            console.log(`[edogawa] API 全链成功（时间页跳 + 直提）: ${batchLabel}`)
            let apiFee = null
            if (api.completeUrl && curPage) {
              await curPage.goto(api.completeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
              apiFee = await extractFee(curPage)
            }
            // HTTP 会话无页面时不去完成页抓费用：费用置 null，后续官网
            // 预约同步会从预约列表对账（与 API 直提抓不到费用时一致）。
            console.log(`[edogawa] 预热批量抢场成功（第 ${attempt} 次）: ${batchLabel}`, apiFee ? `费用 ${apiFee.total ?? '-'}円` : '')
            return {
              success: true,
              message: `已提交预约: ${batchLabel}`,
              fee: apiFee,
              booked: [slot],
              dropped: []
            }
          }
          if (api.kind === 'dry-run') {
            return { success: false, dryRun: true, message: `演练未提交: ${batchLabel}`, fee: null, booked: [], dropped: [{ slot, reason: '演练：Validate 通过，未提交' }] }
          }
          if (api.kind === 'business') {
            // 官网业务拒绝（Next 阶段，api.message 带官网原错误）：Validate
            // 已通过、申请数据无误，被拒只能是可用性/数量类规则，浏览器链
            // 提交同一申请必然同拒（2026-12-02 模拟实测白耗约 24 秒）。
            // 不回退、不重试，直接判该目标失败，由批量循环换下一个目标。
            console.log(`[edogawa] API 直提被官网业务拒绝，不回退 UI（${batchLabel}）: ${api.message}`)
            await evidence()
            return {
              success: false,
              message: `官网业务拒绝: ${api.message}`,
              fee: null,
              booked: [],
              dropped: [{ slot, reason: api.message }]
            }
          }
          if (platformConfig.RELEASE_DRY_RUN) {
            return { success: false, dryRun: false, kind: 'technical', message: `演练失败（API 直提未成功 ${api.stage}: ${api.message}）`, fee: null, booked: [], dropped: [{ slot, reason: api.message }] }
          }
          console.log(`[edogawa] API 直提（html）未成功（${api.stage}: ${api.message}），回退浏览器路径`)
        } else if (platformConfig.RELEASE_DRY_RUN) {
          // 演练下时间页跳失败 ≠ Validate 通过：不标 dryRun、不占成功名额，
          // 业务类（选不到格=已被抢 / SelectTime Next 被拒=未开放等）标
          // kind=business 触发替补顺位；技术类留尾部重试口径。绝不回退
          // 浏览器提交（演练硬约束）。
          const hopKind = (hop.stage === 'select' || hop.stage === 'next') ? 'business' : 'technical'
          return { success: false, dryRun: false, kind: hopKind, message: `演练失败（时间页跳未成功 ${hop.stage}: ${hop.message}）`, fee: null, booked: [], dropped: [{ slot, reason: hop.message }] }
        } else {
          console.log(`[edogawa] API 时间页跳未成功（${hop.stage}: ${hop.message}），回退浏览器路径`)
        }
      }
      if (!curPage) {
        // HTTP 会话形态走到这里 = 本批 API 链未成、需要 UI 回退：经
        // ensurePage 临时拉起浏览器并登录，拿到真实 page/req 后继续
        // 浏览器链（ensurePage 由 bookBatchesWithPreparedSession 提供；
        // 缺失说明调用方没准备回退通道，按失败处理）。
        if (!opts.ensurePage) throw new Error('HTTP 会话无浏览器回退通道（ensurePage 未提供）')
        const s = await opts.ensurePage()
        curPage = s.page
        curReq = s.req
      }
      if (!curPage.url().includes('AvailabilityCheckApplySelectTime')) {
        await curPage.goto(timeUrl, { waitUntil: 'domcontentloaded' })
        // 快路径：不等固定 1s；时间页下一步按钮出现即继续（20s 上限）
        await curPage.waitForSelector('.fixed-bottom ul.buttons button[class*="btn-primary"]', { state: 'attached', timeout: 20000 })
          .catch(() => { throw new Error('时间页加载超时') })
      }
      // 逐个勾选批次内时段
      let selected = []
      const incomplete = []
      for (const slot of batch) {
        const sel = await selectTimeCells(curPage, slot)
        const complete = sel.ok && (sel.expectedCount === 0 || sel.selected === sel.expectedCount)
        if (complete) selected.push(slot)
        else incomplete.push({ slot, reason: sel.reason || '未找到匹配的空闲时段' })
      }
      if (selected.length === 0) {
        lastError = incomplete.map(g => `${g.slot.time}: ${g.reason}`).join('; ')
        if (Date.now() < openMs) {
          if (attempt === 1 || attempt % 30 === 0) {
            console.log(`[edogawa] 预热批次 #${attempt}（${batchLabel}）：尚未开放（${lastError}），2 秒后重试`)
          }
          await waitRetry()
          continue
        }
        await evidence()
        return {
          success: false,
          message: `预约失败（场地/时间已变）: ${lastError}`,
          fee: null,
          booked: [],
          dropped: incomplete
        }
      }
      await clickNext(curPage, { fast: true })
      // API 直提优先（放号路径专用，2026-12-02 用户拍板 B 方案）：详情页字段
      // 收割 → Validate → Next，全程走同一 context 的 HTTP 请求，不再驱动
      // 页面表单（2026-11-12 实战中 UI 填表是主要流程性失败点）。失败时
      // 回退到下面的 UI 路径（fillApplyDetail+submitApply）完成本批，
      // 不中断批量；回退后失败分类/重试沿用既有逻辑（submitApply 的结果
      // 判断、时刻前 2 秒重试等都不变）。唯一例外：Next 阶段被官网业务
      // 拒绝（kind='business'）不回退 UI 填表——同一申请必然同拒，直接
      // 判该目标失败。费用：API 成功时去完成页抓
      // extractFee，抓不到置 null（后续官网预约同步会从预约列表对账）。
      let fee = null
      let result = null
      const api = await submitViaApi({ req: curReq, page: curPage, platformConfig, dryRun: !!platformConfig.RELEASE_DRY_RUN })
      if (api.ok) {
        console.log(`[edogawa] API 直提成功: ${batchLabel}`)
        if (api.completeUrl) {
          await curPage.goto(api.completeUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
          fee = await extractFee(curPage)
        }
        result = { ok: true, url: api.completeUrl, note: 'API直提' }
      } else if (api.kind === 'dry-run') {
        return { success: false, dryRun: true, message: `演练未提交: ${batchLabel}`, fee: null, booked: [], dropped: selected.map(s => ({ slot: s, reason: '演练：Validate 通过，未提交' })).concat(incomplete) }
      } else if (api.kind === 'business') {
        // 官网业务拒绝（Next 阶段，api.message 带官网原错误）：与全接口链
        // 处同一规则——UI 填表提交同一申请必然同拒，不回退、不重试，
        // 直接判该目标失败，由批量循环换下一个目标。
        console.log(`[edogawa] API 直提被官网业务拒绝，不回退 UI 填表（${batchLabel}）: ${api.message}`)
        await evidence()
        return {
          success: false,
          message: `官网业务拒绝: ${api.message}`,
          fee: null,
          booked: [],
          dropped: selected.map(s => ({ slot: s, reason: api.message })).concat(incomplete)
        }
      } else if (platformConfig.RELEASE_DRY_RUN) {
        // 演练硬约束：Validate 未通过/技术失败也绝不回退 UI 真提交；
        // 不标 dryRun、不占名额，按技术失败处理。
        return { success: false, dryRun: false, kind: 'technical', message: `演练失败（API 直提未成功 ${api.stage}: ${api.message}）`, fee: null, booked: [], dropped: selected.map(s => ({ slot: s, reason: api.message })).concat(incomplete) }
      } else {
        console.log(`[edogawa] API 直提未成功（${api.stage}: ${api.message}），回退 UI 路径`)
        await fillApplyDetail(curPage, platformConfig)
        fee = await extractFee(curPage)
        result = await submitApply(curPage, { skipLoginCheck: true, fast: true })
      }
      if (!result.ok) {
        lastError = result.message
        // 业务失败（已被预约等）不重试；放号时刻后任何失败都不重试——
        // 时刻后失败即该时段已被约满，马上抢下一个，不在上面空转。
        // 只有时刻前（尚未开放）才 2 秒循环等开门。
        const businessFail = /已被预约|已被.*预约|空きがありません|空きがない|満席/.test(result.message)
        if (!businessFail && Date.now() < openMs) {
          if (attempt === 1 || attempt % 30 === 0) {
            console.log(`[edogawa] 预热批次 #${attempt}（${batchLabel}）：提交失败（${lastError}），2 秒后重试`)
          }
          if (curPage) await dismissErrorModal(curPage, attempt)
          await waitRetry()
          continue
        }
        await evidence()
        return {
          success: false,
          message: result.message,
          fee: null,
          booked: [],
          dropped: selected.map(s => ({ slot: s, reason: result.message })).concat(incomplete)
        }
      }
      console.log(`[edogawa] 预热批量抢场成功（第 ${attempt} 次）: ${batchLabel}`, fee ? `费用 ${fee.total ?? '-'}円` : '')
      return {
        success: true,
        message: `已提交预约: ${batchLabel}`,
        fee,
        booked: selected,
        dropped: incomplete
      }
    } catch (e) {
      // 未开放：明细表单未出现 / Next 被拒 / 按钮不可用 / 超时 → 2 秒后重试
      lastError = e.message
      const notOpen = e.message.includes('未找到利用人数输入框')
        || e.message.includes('申込按钮一直不可用')
        || e.message.includes('Next 失败')
        || e.message.includes('未到达时间选择页')
        || e.message.includes('未找到该时段')
        || e.message.includes('Timeout')
        || e.message.includes('timeout')
        || e.message.includes('超时')
      if (notOpen && Date.now() < deadline && Date.now() < openMs) {
        if (attempt === 1 || attempt % 30 === 0) {
          console.log(`[edogawa] 预热批次 #${attempt}（${batchLabel}）：尚未开放（${e.message}），2 秒后重试`)
        }
        // Next 被拒 / 明细表单未出现后，站点常留一个错误弹窗在时间页上：
        // 不关掉它，下一次选时段/点击会被遮挡。关掉后再等 2 秒重试。
        if (curPage) await dismissErrorModal(curPage, attempt)
        await waitRetry()
        continue
      }
      await evidence()
      console.log(`[edogawa] 预热批量抢场失败 (${batchLabel}):`, e.message)
      return {
        success: false,
        message: e.message,
        fee: null,
        booked: [],
        dropped: batch.map(s => ({ slot: s, reason: e.message }))
      }
    }
  }
}

module.exports = {
  bookSlot,
  bookSlotViaApi,
  bookSlotViaBrowser,
  resolveDailyTimeUrl,
  selectionCoverage,
  buildRemainderSlots,
  formatDailyTimingLine,
  formatDailyFallbackLine,
  prepareSession,
  prepareHttpSession,
  bookBatchesWithPreparedSession,
  teardownPreparedRun,
  bookOneBatch,
  groupSlotsIntoBatches,
  BATCH_SLOTS_PER_APPLICATION,
  SINGLE_DAY_TERM,
  querySingleDay,
  isSelectDaysPage,
  nextToTimePage,
  getGrabDeadlineMs,
  getReleaseOpenMs,
  createReq,
  findSomeCell,
  findSomeCells,
  courtLetter,
  parseCourts,
  selectTimeCells,
  clickNext,
  handleLogin,
  loginFirst,
  fillApplyDetail,
  submitApply,
  extractFee,
  toHHMM
}
