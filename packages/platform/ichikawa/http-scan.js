/**
 * Ichikawa 扫描纯 HTTP 版（ADDITIVE：fetchSlots 优先走这里，技术失败回退浏览器）
 *
 * 背景：市川站是 ASP.NET WebForms（postback + ViewState，会话 id 在 URL 的
 * (S(...)) 段里）。原扫描每 45 秒拉起一次 Chromium 点完六步页面链；本站点
 * 2026-12-05 实测不拦纯 fetch（Incapsula 只发 cookie、不做 JS 挑战），整条
 * 链可纯 HTTP 复现，单轮约 2.5–3.6 秒，且不再占用浏览器资源。
 *
 * 链路（2026-12-05 osg21 探针录制 + 表单 diff 实证）：
 *   GET / → GET StartPage.aspx?Startpage=ModeSelect&LocaleString=<UTC 串>
 *     → 302 链 → Wg_ModeSelect.aspx
 *   POST Wg_ModeSelect（提交按钮 dlSSCategory$*$btnSSCategory=スポーツ施設）
 *     → Wg_ShisetsuIchiran.aspx
 *   POST Wg_ShisetsuIchiran：场地是「值=场地名」的 submit 按钮，其同名
 *     h_ 隐藏字段即选择状态，置 True；__EVENTTARGET=ucPCFooter$btnForward
 *     → Wg_NichijiSentaku.aspx
 *   POST Wg_NichijiSentaku：期间按钮 rbtnDay/Week/TwoWeek/Month 对应的
 *     h_rbtn* 单选置位（其余置 False）+ Forward
 *     → Wg_ShisetsubetsuAkiJoukyou.aspx（月历页）
 *   月历页选日是纯客户端切换（DCC 返回 false，不发请求）：被点单元格的隐藏
 *     字段 h_<链接id> 由「  ○  」变成「選択○」，h_SelectedCnt 累加。选日
 *     规则与 login.js autoSelectWeekdays 完全一致（候选顺序、周末优先的
 *     两遍扫描、上限 10；注意月历表头是「5土」格式、无（曜），原实现的
 *     曜日偏好在此版式下实际不命中、退化为 DOM 顺序——此处原样保留）。
 *   POST 月历页（带上选择字段）→ Wg_JikantaibetsuAkiJoukyou.aspx（时间页，
 *     每个被选日期一张 dgTable；可订时段是 <a> 链接、已过时段是纯文本
 *     <span>——parser.js 只认链接，正是站点自己的可订信号）。
 *   时间页按 parser.js 同规则解析（本文件内的迷你 DOM 移植），返回与
 *     parsePage 完全同形状的 raw 记录，标准化仍由 adapter 统一完成。
 *
 * 契约：任何一步不符合预期（页面标识缺失、场地找不到、结构变化、网络
 * 错误）都抛错，由 adapter 回退浏览器扫描；返回 [] 只代表月历页确实
 * 没有 ○/△（与浏览器版同语义）。配置 HTTP_SCAN=false 可整体关闭。
 * 预约（book）不走这里，仍为浏览器实现。
 */
'use strict'

// ---------------- 迷你 DOM（只实现解析本站页面所需的子集） ----------------
const VOID_TAGS = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr'])
const RAW_TAGS = new Set(['script', 'style'])

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/gi, '&')
}

function parseAttrs(s) {
  const attrs = {}
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g
  let m
  while ((m = re.exec(s)) !== null) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null }
  let cur = root
  let i = 0
  const n = html.length
  const pushText = (t) => { if (t) cur.children.push({ tag: '#text', text: decodeEntities(t), parent: cur }) }
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt === -1) { pushText(html.slice(i)); break }
    if (lt > i) pushText(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    const gt = html.indexOf('>', lt)
    if (gt === -1) break
    const rawTag = html.slice(lt + 1, gt)
    i = gt + 1
    if (rawTag.startsWith('!') || rawTag.startsWith('?')) continue
    const closeMatch = rawTag.match(/^\/\s*([a-zA-Z0-9]+)/)
    if (closeMatch) {
      const tag = closeMatch[1].toLowerCase()
      let p = cur
      while (p !== root && p.tag !== tag) p = p.parent
      if (p !== root) cur = p.parent
      continue
    }
    const openMatch = rawTag.match(/^([a-zA-Z0-9]+)([\s\S]*?)$/)
    if (!openMatch) continue
    const tag = openMatch[1].toLowerCase()
    const selfClose = /\/\s*$/.test(rawTag)
    // 表格元素隐式闭合（ASP.NET 一般显式闭合，这里兜底）
    if (tag === 'td' || tag === 'th') { while (cur.tag === 'td' || cur.tag === 'th') cur = cur.parent }
    if (tag === 'tr') { while (cur.tag === 'td' || cur.tag === 'th' || cur.tag === 'tr') cur = cur.parent }
    const el = { tag, attrs: parseAttrs(openMatch[2] || ''), children: [], parent: cur }
    cur.children.push(el)
    if (RAW_TAGS.has(tag) && !selfClose) {
      const closeIdx = html.toLowerCase().indexOf(`</${tag}`, i)
      const textEnd = closeIdx === -1 ? n : closeIdx
      if (textEnd > i) el.children.push({ tag: '#text', text: html.slice(i, textEnd), parent: el })
      if (closeIdx === -1) { i = n } else {
        const cgt = html.indexOf('>', closeIdx)
        i = cgt === -1 ? n : cgt + 1
      }
      continue
    }
    if (!VOID_TAGS.has(tag) && !selfClose) cur = el
  }
  return root
}

function innerText(node) {
  if (node.tag === '#text') return node.text
  let out = ''
  for (const c of node.children || []) out += innerText(c)
  return out
}

function* walk(node) {
  for (const c of node.children || []) {
    if (c.tag === '#text') continue
    yield c
    yield* walk(c)
  }
}

function findAll(node, pred) {
  const out = []
  for (const el of walk(node)) if (pred(el)) out.push(el)
  return out
}

function firstDesc(node, pred) {
  for (const el of walk(node)) if (pred(el)) return el
  return null
}

function closest(node, tag) {
  let p = node.parent
  while (p) { if (p.tag === tag) return p; p = p.parent }
  return null
}

function isDescendant(node, anc) {
  let p = node.parent
  while (p) { if (p === anc) return true; p = p.parent }
  return false
}

function tableRows(table) {
  return findAll(table, el => el.tag === 'tr').filter(tr => closest(tr, 'table') === table)
}

function rowCells(tr) {
  return (tr.children || []).filter(c => c.tag === 'td' || c.tag === 'th')
}

// ---------------- WebForms 表单 ----------------
function extractForm(root) {
  const form = firstDesc(root, el => el.tag === 'form')
  if (!form) throw new Error('页面里找不到 form')
  const fields = []
  for (const el of walk(form)) {
    if (el.tag === 'input') {
      const type = (el.attrs.type || 'text').toLowerCase()
      fields.push({ name: el.attrs.name, type, value: el.attrs.value ?? '', checked: 'checked' in el.attrs, disabled: 'disabled' in el.attrs, id: el.attrs.id })
    } else if (el.tag === 'select') {
      const opts = findAll(el, o => o.tag === 'option')
      const sel = opts.find(o => 'selected' in o.attrs) || opts[0]
      fields.push({ name: el.attrs.name, type: 'select', value: sel ? (sel.attrs.value ?? innerText(sel)) : '', disabled: 'disabled' in el.attrs })
    } else if (el.tag === 'textarea') {
      fields.push({ name: el.attrs.name, type: 'textarea', value: innerText(el), disabled: 'disabled' in el.attrs })
    }
  }
  return { action: form.attrs.action || '', fields: fields.filter(f => f.name) }
}

// 浏览器提交字段集：非按钮控件全量（checkbox/radio 仅 checked），再叠加覆盖与提交按钮
function buildPostBody(form, overrides = {}, submitField = null) {
  const params = new URLSearchParams()
  const overridden = new Set()
  for (const f of form.fields) {
    if (f.disabled) continue
    if (['submit', 'button', 'image', 'reset', 'file'].includes(f.type)) continue
    if ((f.type === 'checkbox' || f.type === 'radio') && !f.checked) continue
    let v = f.value
    if (Object.prototype.hasOwnProperty.call(overrides, f.name)) { v = overrides[f.name]; overridden.add(f.name) }
    params.append(f.name, v)
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (!overridden.has(k)) params.append(k, v)
  }
  if (submitField) params.append(submitField.name, submitField.value)
  return params
}

// ---------------- HTTP 会话（cookie jar 与 edogawa 扫描客户端同款语义） ----------------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

class CookieJar {
  constructor() { this.map = new Map() }
  extract(res) {
    let list = []
    if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie() || []
    else {
      const single = res.headers.get('set-cookie')
      if (single) list = [single]
    }
    for (const c of list) {
      const [pair] = String(c).split(';')
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

class WebFormsSession {
  constructor(baseUrl) {
    this.base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/'
    this.jar = new CookieJar()
  }
  async request(url, { method = 'GET', body = null } = {}) {
    const res = await fetch(url, {
      method,
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja-JP,ja;q=0.9',
        ...(this.jar.header() ? { Cookie: this.jar.header() } : {}),
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
      }
    })
    this.jar.extract(res)
    const text = await res.text()
    return { status: res.status, url: res.url, html: text }
  }
  async get(url) { return this.request(url) }
  async postForm(page, overrides, submitField) {
    const form = extractForm(parseHtml(page.html))
    const body = buildPostBody(form, overrides, submitField)
    const actionUrl = new URL(form.action || page.url, page.url).href
    return this.request(actionUrl, { method: 'POST', body })
  }
}

// ---------------- 时间页解析（parser.js 同规则的迷你 DOM 移植） ----------------
function parseTimeGridHtml(html, skipCourtContains) {
  const root = parseHtml(html)
  const shouldSkipCourtRow = (courtText) =>
    Array.isArray(skipCourtContains) &&
    skipCourtContains.some(sub => sub && String(courtText).includes(sub))

  const halfNum = (s) => String(s).replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))

  function resolveRawDateTimeForColumn(headers, j, timesArr, slotColStart) {
    const row0 = halfNum(innerText(headers[0])).replace(/\s/g, '')
    const col = halfNum(innerText(headers[j])).replace(/\s/g, '')
    let rawDate = row0
    let rawTime = timesArr[j - slotColStart]
    const ymdCol = col.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/)
    if (ymdCol) {
      rawDate = ymdCol[0]
      let rest = col.slice(ymdCol.index + ymdCol[0].length)
      const wd = rest.match(/^（[月火水木金土日]）/)
      if (wd) { rawDate += wd[0]; rest = rest.slice(wd[0].length) }
      const tm = rest.match(/(\d{1,2}:\d{2})[～~\-](\d{1,2}:\d{2})/)
      if (tm) rawTime = `${tm[1]}～${tm[2]}`
      return { rawDate, rawTime }
    }
    const mdCol = col.match(/(\d{1,2})月(\d{1,2})日/)
    if (mdCol) {
      const yFromRow = row0.match(/(\d{4})年/)
      if (yFromRow) {
        rawDate = `${yFromRow[1]}年${mdCol[1]}月${mdCol[2]}日`
        let rest = col.slice(mdCol.index + mdCol[0].length)
        const wd = rest.match(/^（[月火水木金土日]）/)
        if (wd) { rawDate += wd[0]; rest = rest.slice(wd[0].length) }
        const tm = rest.match(/(\d{1,2}:\d{2})[～~\-](\d{1,2}:\d{2})/)
        if (tm) rawTime = `${tm[1]}～${tm[2]}`
        return { rawDate, rawTime }
      }
    }
    const dotMd = col.match(/(\d{1,2})\.(\d{1,2})（([月火水木金土日])）/)
    if (dotMd) {
      const ymdRow = row0.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/)
      if (ymdRow) {
        rawDate = `${ymdRow[1]}年${Number(dotMd[1])}月${Number(dotMd[2])}日（${dotMd[3]}）`
        const after = col.slice(dotMd.index + dotMd[0].length)
        const tm = after.match(/(\d{1,2}:\d{2})[～~\-](\d{1,2}:\d{2})/)
        if (tm) rawTime = `${tm[1]}～${tm[2]}`
        return { rawDate, rawTime }
      }
    }
    const slashMd = col.match(/(\d{1,2})\/(\d{1,2})（([月火水木金土日])）/)
    if (slashMd) {
      const ymdRow = row0.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/)
      if (ymdRow) {
        rawDate = `${ymdRow[1]}年${Number(slashMd[1])}月${Number(slashMd[2])}日（${slashMd[3]}）`
        const after = col.slice(slashMd.index + slashMd[0].length)
        const tm = after.match(/(\d{1,2}:\d{2})[～~\-](\d{1,2}:\d{2})/)
        if (tm) rawTime = `${tm[1]}～${tm[2]}`
        return { rawDate, rawTime }
      }
    }
    return { rawDate, rawTime }
  }

  function placeNameForDgTable(dgTable) {
    const tb = closest(dgTable, 'tbody')
    if (tb) {
      const a = firstDesc(tb, el => el.tag === 'a' && (el.attrs.id || '').includes('lnkShisetsu'))
      if (a) return innerText(a).replace(/\s+/g, ' ').trim()
    }
    let p = dgTable.parent
    for (let n = 0; n < 28 && p; n++) {
      if (p.tag === 'table' && p !== dgTable) {
        const a = firstDesc(p, el => el.tag === 'a' && (el.attrs.id || '').includes('lnkShisetsu'))
        if (a && !isDescendant(a, dgTable)) return innerText(a).replace(/\s+/g, ' ').trim()
      }
      p = p.parent
    }
    return ''
  }

  function slotColumnStartIndex(headerTds) {
    const h1 = String(headerTds[1] ? innerText(headerTds[1]) : '').replace(/\s/g, '')
    return h1.includes('定員') ? 2 : 1
  }

  const result = []
  const dgTables = findAll(root, el => el.tag === 'table' && (el.attrs.id || '').includes('dgTable'))
  for (const table of dgTables) {
    const currentPlace = placeNameForDgTable(table)
    const rows = tableRows(table)
    if (rows.length === 0) continue
    const headers = rowCells(rows[0])
    const slot0 = slotColumnStartIndex(headers)
    const times = []
    for (let i = slot0; i < headers.length; i++) times.push(innerText(headers[i]).replace(/\s/g, ''))
    for (let i = 1; i < rows.length; i++) {
      const tds = rowCells(rows[i])
      if (tds.length === 0) continue
      const court = innerText(tds[0]).trim()
      if (shouldSkipCourtRow(court)) continue
      for (let j = slot0; j < tds.length; j++) {
        const link = firstDesc(tds[j], el => el.tag === 'a')
        if (!link) continue
        const val = innerText(link).replace(/\s/g, '')
        if (val !== '○' && val !== '△') continue
        const { rawDate, rawTime: rawTimeFromCol } = resolveRawDateTimeForColumn(headers, j, times, slot0)
        const formatStr = str => String(str).toLowerCase().replace(/　/g, ' ')
          .replace(/[０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0)).replace(/\s+/g, ' ').trim()
        const dateMatch = rawDate.match(/(\d+)年(\d+)月(\d+)日/)
        let dateFormatted = rawDate
        let dateDisplay = ''
        if (dateMatch) {
          const y = dateMatch[1]
          const mo = String(dateMatch[2]).padStart(2, '0')
          const d = String(dateMatch[3]).padStart(2, '0')
          dateFormatted = `${y}-${mo}-${d}`
          const moNum = Number(dateMatch[2])
          const dday = String(dateMatch[3]).padStart(2, '0')
          const wdMatch = rawDate.match(/（([月火水木金土日])）/)
          dateDisplay = wdMatch ? `${moNum}.${dday}（${wdMatch[1]}）` : `${moNum}.${dday}`
        }
        const normalized = String(rawTimeFromCol || '').replace(/[０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
          .replace(/：/g, ':').replace(/～/g, '~').trim()
        const [startRaw = '0', endRaw = '0'] = normalized.split('~')
        const toHour = (s) => {
          const t = String(s || '').trim()
          const h = Number(t.includes(':') ? t.split(':')[0] : t)
          return Number.isNaN(h) ? '0' : String(h)
        }
        const timeFormatted = `${toHour(startRaw)}-${toHour(endRaw)}`
        result.push({
          origin: { place: currentPlace, court, domId: link.attrs.id || '', time: rawTimeFromCol, date: rawDate },
          place: currentPlace,
          court: formatStr(court),
          date: dateFormatted,
          time: timeFormatted,
          dateDisplay,
          domId: link.attrs.id || '',
          uid: formatStr(`${currentPlace}_${court}_${dateFormatted}_${timeFormatted}`)
        })
      }
    }
  }
  return result
}

// ---------------- 月历页选日（login.js autoSelectWeekdays 的同规则移植） ----------------
function selectMonthlyMarks(root, platformConfig, skipCourtContains) {
  const autoWeekdays = platformConfig.AUTO_WEEKDAY_FILTER || []
  const shouldSkipCourtRow = (rowCourtNorm) =>
    Array.isArray(skipCourtContains) &&
    skipCourtContains.some(sub => sub && rowCourtNorm.includes(sub))
  const weekdayMap = { '日': 0, '月': 1, '火': 2, '水': 3, '木': 4, '金': 5, '土': 6 }
  const preferred = autoWeekdays.map(w => weekdayMap[w])
  const candidates = []
  const dgTables = findAll(root, el => el.tag === 'table' && (el.attrs.id || '').includes('dgTable'))
  for (const table of dgTables) {
    const rows = tableRows(table)
    if (rows.length === 0) continue
    const headers = rowCells(rows[0])
    if (headers.length === 0) continue
    const h1 = String(headers[1] ? innerText(headers[1]) : '').replace(/\s/g, '')
    const slot0 = h1.includes('定員') ? 2 : 1
    const row0Wd = String(innerText(headers[0])).replace(/\s/g, '').match(/（([月火水木金土日])）/)
    const rowWeekday = row0Wd ? row0Wd[1] : null
    const colWeekdays = []
    for (let i = slot0; i < headers.length; i++) {
      const text = innerText(headers[i]).replace(/\s/g, '')
      const m = text.match(/（([月火水木金土日])）/)
      colWeekdays.push(m ? m[1] : rowWeekday)
    }
    for (let i = 1; i < rows.length; i++) {
      const tds = rowCells(rows[i])
      if (tds.length === 0) continue
      const rowCourt = innerText(tds[0]).replace(/\s/g, '')
      if (shouldSkipCourtRow(rowCourt)) continue
      for (let j = slot0; j < tds.length; j++) {
        const link = firstDesc(tds[j], el => el.tag === 'a')
        if (!link) continue
        const val = innerText(link).replace(/\s/g, '')
        if (val !== '○' && val !== '△') continue
        candidates.push({ linkId: link.attrs.id || '', mark: val, weekday: colWeekdays[j - slot0], selected: false })
      }
    }
  }
  let count = 0
  const MAX = 10
  for (const c of candidates) {
    if (count >= MAX) break
    const wd = weekdayMap[c.weekday]
    if (preferred.includes(wd)) { c.selected = true; count++ }
  }
  for (const c of candidates) {
    if (count >= MAX) break
    if (c.selected) continue
    c.selected = true; count++
  }
  return candidates.filter(c => c.selected)
}

// ---------------- 扫描主链 ----------------
const DURATION_RBTN = { '1日': 'Day', '1週間': 'Week', '2週間': 'TwoWeek', '1ヶ月': 'Month' }

function getSkipCourtContains(platformConfig) {
  const raw = platformConfig?.SKIP_COURT_CONTAINS
  if (!Array.isArray(raw)) return []
  return raw.map(s => String(s || '').trim()).filter(Boolean)
}

/**
 * 走完「入口 → 选场 → 选期间 → 月历选日」到达时间页（扫描与预约共用）。
 * 返回 { session, page, onTimePage }；月历页无 ○/△ 时 onTimePage=false
 * 且 page 为月历页。任何技术性失败都抛错（由 adapter 回退浏览器）。
 */
async function reachTimePage(baseUrl, platformConfig, log = () => {}) {
  const places = platformConfig.TARGET_PLACE || []
  const durMap = platformConfig.BOOK_DURATION_MAP
  const durationText = (durMap && durMap[platformConfig.BOOK_DURATION]) || '1ヶ月'
  const skipCourtContains = getSkipCourtContains(platformConfig)
  const s = new WebFormsSession(baseUrl)

  // 1) 入口 → ModeSelect
  await s.get(s.base)
  const startUrl = `${s.base}StartPage.aspx?Startpage=ModeSelect&LocaleString=${encodeURIComponent(new Date().toUTCString())}`
  let page = await s.get(startUrl)
  if (!page.html.includes('dlSSCategory')) throw new Error(`未到达 ModeSelect（${page.status} ${page.url} len=${page.html.length}）`)
  log(`[节点] 入口链完成 → ModeSelect ${page.status} ${page.url}`)

  // 2) ModeSelect：点「スポーツ施設」提交按钮 → ShisetsuIchiran
  {
    const form = extractForm(parseHtml(page.html))
    const btn = form.fields.find(f => f.type === 'submit' && f.value === 'スポーツ施設')
    if (!btn) throw new Error('ModeSelect 找不到 スポーツ施設 按钮')
    page = await s.postForm(page, {}, { name: btn.name, value: btn.value })
    if (!page.html.includes('dgShisetsuList')) throw new Error(`未到达 ShisetsuIchiran（${page.status} ${page.url} len=${page.html.length}）`)
    log(`[节点] 模式选择（スポーツ施設）→ ShisetsuIchiran ${page.status}`)
  }

  // 3) ShisetsuIchiran：目标场地的 h_ 隐藏字段置 True → Forward → NichijiSentaku
  {
    const form = extractForm(parseHtml(page.html))
    const overrides = { __EVENTTARGET: 'ucPCFooter$btnForward', __EVENTARGUMENT: '' }
    for (const place of places) {
      const btn = form.fields.find(f => f.type === 'submit' && f.value === place)
      if (!btn) throw new Error(`ShisetsuIchiran 找不到场地: ${place}`)
      overrides[`h_${btn.name}`] = 'True'
    }
    page = await s.postForm(page, overrides, null)
    if (!page.html.includes('rbtnMonth')) throw new Error(`未到达 NichijiSentaku（${page.status} ${page.url} len=${page.html.length}）`)
    log(`[节点] 选场完成 [${places.join(', ')}] → NichijiSentaku ${page.status}`)
  }

  // 4) NichijiSentaku：期间单选置位 → Forward → 月历页
  {
    const key = DURATION_RBTN[durationText]
    if (!key) throw new Error(`未知期间文本: ${durationText}`)
    const overrides = { __EVENTTARGET: 'ucPCFooter$btnForward', __EVENTARGUMENT: '' }
    for (const k of Object.values(DURATION_RBTN)) overrides[`h_rbtn${k}`] = k === key ? 'True' : 'False'
    page = await s.postForm(page, overrides, null)
    if (!page.html.includes('dgTable')) throw new Error(`未到达月历页 AkiJoukyou（${page.status} ${page.url} len=${page.html.length}）`)
    log(`[节点] 期间选择 [${durationText}] → 月历页 ${page.status}`)
  }

  // 5) 月历页选日（客户端切换的等价字段改写）→ Forward → 时间页
  const selected = selectMonthlyMarks(parseHtml(page.html), platformConfig, skipCourtContains)
  log(`[节点] 月历选日: 选中 ${selected.length} 天 [${selected.map(c => c.linkId.split('_b').pop()).join(', ')}]`)
  if (selected.length === 0) return { session: s, page, onTimePage: false }
  {
    const overrides = { __EVENTTARGET: 'ucPCFooter$btnForward', __EVENTARGUMENT: '', h_SelectedCnt: String(selected.length) }
    for (const c of selected) {
      if (!c.linkId) throw new Error('月历页 ○/△ 链接缺少 id')
      overrides[`h_${c.linkId}`] = `選択${c.mark}`
    }
    page = await s.postForm(page, overrides, null)
    if (!page.html.includes('dgTable')) throw new Error(`未到达时间页 Jikantaibetsu（${page.status} ${page.url} len=${page.html.length}）`)
    log(`[节点] 月历 Forward → 时间页 ${page.status} ${page.url.split('/').pop()}`)
  }
  return { session: s, page, onTimePage: true }
}

/**
 * 纯 HTTP 扫描，返回与 parser.js parsePage 同形状的 raw 记录数组。
 * 任何技术性失败都抛错（由 adapter 回退浏览器扫描）。
 */
async function fetchRawSlotsHttp(baseUrl, platformConfig) {
  const { page, onTimePage } = await reachTimePage(baseUrl, platformConfig)
  if (!onTimePage) return []
  return parseTimeGridHtml(page.html, getSkipCourtContains(platformConfig))
}

module.exports = {
  fetchRawSlotsHttp,
  reachTimePage,
  parseTimeGridHtml,
  getSkipCourtContains,
  WebFormsSession,
  _dom: { parseHtml, innerText, findAll, firstDesc, extractForm }
}
