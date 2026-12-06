/**
 * 市川官网预约取消（纯 HTTP，按次登录，会话用完即弃）
 *
 * 探查结论（2026-12-06，osg22 只读探查：全程只登录/翻页，未提交任何
 * 取消；账号当时无未来预约，确认/完了页未直接观测，见下方说明）：
 * 站点 = 市川市公共施設予約システム（OEC，ASP.NET WebForms，会话 id
 * 在 URL 的 (S(...)) 段里），与扫描/预约同一站点、同一套 WebForms
 * 字段语义（http-scan.js 的 WebFormsSession 直接复用）。
 *
 * 登录与入口（逐页实测）：
 *   GET 入口 → StartPage.aspx?Startpage=ModeSelect → 提交按钮
 *   rbtnLogin（ログインする）→ Wg_Login.aspx（txtID / txtPass +
 *   Forward，与 http-book 同源凭据 USER_ID / PASSWORD）→ 回
 *   ModeSelect（rbtnLogin 变 ログアウトする = 已登录）→ 提交按钮
 *   btnNormal（公共施設予約メニュー）→ Wg_KoukyouShisetsuYoyaku-
 *   Moushikomi → 提交按钮 rbtnKakunin（2. 予約内容の確認・取消）→
 *   **Wg_YoyakukakuninTorikeshi.aspx**（默认视图 = 今後の予約）。
 *
 * 列表行结构（以过去预约放宽表示期間实测——行模板与未来预约同一套）：
 *   DataList dlRepeat 按「施設 + 室場」分组：组头是
 *   dlRepeat$ctlXX$tpItem$lnkShisetsu（施設名链接文本）+
 *   lblShitsujouName（第１コート，全角数字）；组内 dgTable 数据行
 *   （ctl02 起）逐格是 lblKariFlg（状態）/ lblDate（YYYY/M/D）/
 *   lblTime（HH:MM～HH:MM）/ lblMoney，行尾三个按钮 btnShosai
 *   （詳細）/ btnBihin（予約／変更）/ **chkTorikeshi（取消）**。
 *   chkTorikeshi 是 OecCheckBox 式切换按钮：浏览器点击时页面 JS
 *   （OecCheckBox.js 的 CheckBoxClick）先把配对隐藏字段
 *   h_<按钮name> 由 "False" 翻成 "True"（纯客户端），因按钮
 *   PB="True" 点击本身还会提交表单（服务端登记选择、列表重显）；
 *   之后按页脚 Forward（次へ）→ 予約取消確認页 → 按「取消」执行
 *   按钮 →（JS confirm 对话框「はい」，纯客户端、无服务端作用）→
 *   予約取消完了页。流程与 OEC 官方利用者マニュアル 4-3 予約の取消
 *   的记载一致（宮崎市/堺市/熊本市同系统手册互相印证）。
 *
 * 可取消性与规则：
 *   - 行的 chkTorikeshi 被 disabled = 该行不可取消（过去的预约实测
 *     全部 disabled；OEC 手册注記：キャンセル料が発生する場合は
 *     取消できません——会产生取消费时同样以 disabled 呈现）。
 *     本模块提交前先查 disabled，是则判 business 定论失败，绝不
 *     硬提交（与江户川查 DisabledIsDelete 同口径）。
 *   - 市川市官方规则：体育施設は利用日の前日までシステム取消可、
 *     当日は施設へ連絡（屋外施設ページでは「利用時間前まで可」と
 *     あり、施設区分で差がある）——最终以站点按钮状态为准，代码不
 *     写死日期规则。
 *   - 费用：使用料は当日窓口払い（列表 lblMoney 多为「施設へ
 *     問合せ」），无在线支付、无在线取消费概念。
 *
 * 未直接观测的部分（诚实标注）：账号无未来预约，予約取消確認页与
 * 完了页的真实 DOM 未能抓取。本模块对确认页只做结构化识别（找
 * value=取消 且 name 不含 chkTorikeshi 的提交按钮；只有切换式
 * 按钮时按列表页同语义带 h_ 翻转提交），识别不了就判技术失败、
 * 绝不乱提交；且**最终成败只认回读**（见下条），确认页形状偏差
 * 最多导致失败、不会假成功。
 *
 * 约束（与江户川取消同一套红线）：
 * - 按次 HTTP 登录，会话用完即弃，不建常驻会话；日常扫描/预约
 *   不经过这里。
 * - 取消成功必须回读预约列表验证目标行已消失才算数；回读仍在 =
 *   未生效（判技术失败）；回读失败不谎报成功。
 * - 严格定位落空时先按「同日 + 同起止分钟」宽松复核：命中疑似行
 *   一律判技术失败、绝不报已取消（江户川 PR #45 教训）。
 * - 站点业务拒绝（按钮 disabled / 确认页错误文案）判
 *   kind:'business' 定论失败；网络/结构异常判 kind:'technical'。
 */
'use strict'

const { WebFormsSession, _dom } = require('./http-scan')
const { parseHtml, innerText, findAll, firstDesc, extractForm } = _dom

const FORWARD = { __EVENTTARGET: 'ucPCFooter$btnForward', __EVENTARGUMENT: '' }
const LIST_PAGE_NAME = 'Wg_YoyakukakuninTorikeshi.aspx'
const SITE_ERROR_RE = /エラー|失敗|できません|既に取消|取り消しできません|取消できません|エラーが発生/

// ---------- 纯函数（可单测） ----------

// 全角数字 → 半角（施設/室場名与日期时间里混用，统一后再比对）
function normDigits(s) {
  return String(s ?? '').replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
}

// 比对用归一：全半角统一 + 去全部空白
function normText(s) {
  return normDigits(s).replace(/\s+/g, '')
}

// bot 记录 time → { start, end }（分钟）。记录形状有 '9-11' 与
// '9:00-11:00' 两种（扫描来源/浏览器来源不同），都接受；解析不了
// 返回 null。
function recordWindowMinutes(record) {
  const m = String(record?.time || '').match(/(\d{1,2})(?::(\d{2}))?\s*[-~～]\s*(\d{1,2})(?::(\d{2}))?/)
  if (!m) return null
  return {
    start: Number(m[1]) * 60 + Number(m[2] || 0),
    end: Number(m[3]) * 60 + Number(m[4] || 0)
  }
}

// 列表行时间格 '13:00～15:00' → { start, end }（分钟）
function cellWindowMinutes(text) {
  const m = normDigits(text).match(/(\d{1,2}):(\d{2})\s*[～~\-]\s*(\d{1,2}):(\d{2})/)
  if (!m) return null
  return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) }
}

// 列表行日期格 '2026/9/5' → '2026-09-05'
function cellDateIso(text) {
  const m = normDigits(text).match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/)
  if (!m) return null
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`
}

// 室場名 → 数字键（'第４コート' → '4'）；无数字返回 null（调用方退回
// 文本比对）。bot 记录的 court 是 parser 归一后的半角形（第4コート）。
function courtNumberKey(court) {
  const m = normDigits(court).match(/(\d+)/)
  return m ? String(Number(m[1])) : null
}

function rowCellsOf(tr) {
  return (tr.children || []).filter(c => c.tag === 'td' || c.tag === 'th')
}

function tableRowsOf(table) {
  return findAll(table, el => el.tag === 'tr').filter(tr => {
    let p = tr.parent
    while (p) { if (p.tag === 'table') return p === table; p = p.parent }
    return false
  })
}

/**
 * 解析预约确认・取消列表页 → { isList, empty, rows }。
 * rows: [{ place, court, date, timeText, startMin, endMin, status,
 *          cancelName, cancelDisabled, hiddenName }]
 * 锚点全部用站点真实 id/name（2026-12-06 实测，见文件头）：组 =
 * dlRepeat_ctlXX_tpItem_dgTable，施設 = 同前缀 lnkShisetsu，
 * 室場 = 同前缀 lblShitsujouName，行格 = lblKariFlg/lblDate/lblTime，
 * 取消按钮 = name 含 chkTorikeshi 的 submit（配对隐藏字段 h_<name>）。
 */
function parseReservationList(html, url = '') {
  const text = String(html || '')
  const root = parseHtml(text)
  // 空列表时正文没有 dlRepeat 行模板，页面身份主要靠 URL / form action
  // 里的页名认定（真实页面两者都有）
  const isList = String(url).includes(LIST_PAGE_NAME) || text.includes(LIST_PAGE_NAME) ||
    (text.includes('予約内容の確認・取消') && text.includes('dlRepeat'))
  const empty = text.includes('現在の予約はありません')
  const rows = []
  const tables = findAll(root, el => el.tag === 'table' && /^dlRepeat_ctl\d+_tpItem_dgTable$/.test(el.attrs.id || ''))
  for (const table of tables) {
    const prefix = (table.attrs.id || '').replace(/_dgTable$/, '')
    const placeEl = firstDesc(root, el => el.attrs.id === `${prefix}_lnkShisetsu`)
    const courtEl = firstDesc(root, el => el.attrs.id === `${prefix}_lblShitsujouName`)
    const place = placeEl ? innerText(placeEl).replace(/\s+/g, ' ').trim() : ''
    const court = courtEl ? innerText(courtEl).replace(/\s+/g, ' ').trim() : ''
    for (const tr of tableRowsOf(table)) {
      const btn = firstDesc(tr, el => el.tag === 'input' && (el.attrs.name || '').includes('chkTorikeshi'))
      if (!btn) continue // 表头行（ctl01）没有取消按钮
      const dateEl = firstDesc(tr, el => /_lblDate$/.test(el.attrs.id || ''))
      const timeEl = firstDesc(tr, el => /_lblTime$/.test(el.attrs.id || ''))
      const statusEl = firstDesc(tr, el => /_lblKariFlg$/.test(el.attrs.id || ''))
      const win = timeEl ? cellWindowMinutes(innerText(timeEl)) : null
      rows.push({
        place,
        court,
        date: dateEl ? cellDateIso(innerText(dateEl)) : null,
        timeText: timeEl ? innerText(timeEl).replace(/\s+/g, ' ').trim() : '',
        startMin: win ? win.start : null,
        endMin: win ? win.end : null,
        status: statusEl ? innerText(statusEl).replace(/\s+/g, ' ').trim() : '',
        cancelName: btn.attrs.name || '',
        cancelDisabled: 'disabled' in btn.attrs,
        hiddenName: `h_${btn.attrs.name || ''}`
      })
    }
  }
  return { isList, empty, rows }
}

/**
 * 在列表行里定位 bot 记录对应的那一行。匹配口径：日期 + 起止时间
 * （分钟）+ 施設名（归一后互含）+ 室場（数字键相等；任一侧无数字
 * 时退回归一文本互含）。找不到返回 null。
 */
function matchReservation(rows, record) {
  if (!Array.isArray(rows) || !record) return null
  const win = recordWindowMinutes(record)
  if (!win || !record.date) return null
  const recPlace = normText(record.place)
  const recCourtKey = courtNumberKey(record.court)
  const recCourtText = normText(record.court)
  for (const row of rows) {
    if (row.date !== record.date) continue
    if (row.startMin !== win.start || row.endMin !== win.end) continue
    const place = normText(row.place)
    if (!place || !recPlace || !(place === recPlace || place.includes(recPlace) || recPlace.includes(place))) continue
    const rowCourtKey = courtNumberKey(row.court)
    if (recCourtKey && rowCourtKey) {
      if (recCourtKey !== rowCourtKey) continue
    } else {
      const rc = normText(row.court)
      if (!rc || !recCourtText || !(rc === recCourtText || rc.includes(recCourtText) || recCourtText.includes(rc))) continue
    }
    return row
  }
  return null
}

/**
 * 宽松复核：与记录同日 + 同起止分钟的行（不看施設/室場）。严格定位
 * 落空但宽松命中 → 官网其实有同日同时段的预约、只是施設/室場口径
 * 没对上，绝不能报「已取消」（江户川 PR #45 红线）。
 */
function findLooseReservations(rows, record) {
  if (!Array.isArray(rows) || !record) return []
  const win = recordWindowMinutes(record)
  if (!win || !record.date) return []
  return rows.filter(r => r.date === record.date && r.startMin === win.start && r.endMin === win.end)
}

// 页面正文里挑第一行站点错误文案（确认/执行步的业务拒绝判定）
function pickSiteError(html) {
  const root = parseHtml(String(html || ''))
  const text = innerText(root)
  const line = text.split('\n').map(s => s.trim()).filter(Boolean).find(s => SITE_ERROR_RE.test(s))
  return line ? line.slice(0, 200) : ''
}

/**
 * 在确认页表单里找「取消」执行按钮：value 归一后恰为 取消 的 submit。
 * 优先 name 不含 chkTorikeshi 的普通提交按钮；只有切换式按钮时返回
 * 它并标 toggle=true（调用方按列表页同语义带 h_ 翻转提交）。
 * 找不到返回 null（调用方判技术失败、绝不乱提交）。
 */
function findConfirmExecuteButton(form) {
  if (!form || !Array.isArray(form.fields)) return null
  const cands = form.fields.filter(f =>
    (f.type === 'submit' || f.type === 'button') &&
    normText(f.value) === '取消' && !f.disabled)
  if (cands.length === 0) return null
  const plain = cands.find(f => !(f.name || '').includes('chkTorikeshi'))
  if (plain) return { name: plain.name, value: plain.value, toggle: false }
  return { name: cands[0].name, value: cands[0].value, toggle: true }
}

// 是否登录页（与 http-book 同判据）
function isLoginPage(page) {
  return (page.url || '').includes('Wg_Login') || (page.html || '').includes('name="txtID"')
}

// ---------- 编排（非纯函数：走 session） ----------

function findSubmitButton(page, name) {
  const form = extractForm(parseHtml(page.html))
  const btn = form.fields.find(f => f.name === name && (f.type === 'submit' || f.type === 'button'))
  return btn ? { form, btn } : { form, btn: null }
}

/**
 * 登录链：入口 → ModeSelect →（rbtnLogin）→ Wg_Login →（凭据 +
 * Forward）→ ModeSelect →（btnNormal）→ 施設予約メニュー →
 * （rbtnKakunin）→ 预约列表页。每步做页面身份校验，形状不对抛错
 * （调用方判技术失败）。返回 { session, listPage }。
 * deps.createSession(baseUrl) 可注入假会话（测试用）。
 */
async function openReservationList(baseUrl, deps = {}) {
  const createSession = deps.createSession || ((u) => new WebFormsSession(u))
  const session = createSession(baseUrl)
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/'

  await session.get(base)
  let page = await session.get(`${base}StartPage.aspx?Startpage=ModeSelect&LocaleString=${encodeURIComponent(new Date().toUTCString())}`)
  if (!page.html.includes('dlSSCategory')) {
    throw new Error(`未到达 ModeSelect（${page.status} ${page.url}）`)
  }
  {
    const { btn } = findSubmitButton(page, 'rbtnLogin')
    if (!btn) throw new Error('ModeSelect 找不到 rbtnLogin（ログインする）')
    page = await session.postForm(page, {}, { name: btn.name, value: btn.value })
  }
  if (!isLoginPage(page)) {
    throw new Error(`未到达登录页 Wg_Login（${page.status} ${page.url}）`)
  }
  page = await session.postForm(page, { ...FORWARD, txtID: process.env.USER_ID, txtPass: process.env.PASSWORD }, null)
  if (isLoginPage(page)) {
    // 与江户川 cancel 同口径：登录未成功判技术失败（上层 500）
    throw new Error('登录失败（仍停留在登录页）')
  }
  {
    const { btn } = findSubmitButton(page, 'btnNormal')
    if (!btn) throw new Error('登录后 ModeSelect 找不到 btnNormal（公共施設予約メニュー）')
    page = await session.postForm(page, {}, { name: btn.name, value: btn.value })
  }
  {
    const { btn } = findSubmitButton(page, 'rbtnKakunin')
    if (!btn) throw new Error('施設予約メニュー找不到 rbtnKakunin（予約内容の確認・取消）')
    page = await session.postForm(page, {}, { name: btn.name, value: btn.value })
  }
  const parsed = parseReservationList(page.html, page.url)
  if (!parsed.isList) {
    throw new Error(`未到达预约列表页（${page.status} ${page.url}）`)
  }
  return { session, listPage: page }
}

// 同一会话内回读列表：当前页 URL 换页名直达列表页（会话段在 URL
// 里）；直达失败（会话异常）时由调用方决定是否重走登录链。
async function refetchListInSession(session, currentPage) {
  const url = String(currentPage?.url || '')
  const listUrl = url.replace(/[^/]+\.aspx(?:\?.*)?$/, LIST_PAGE_NAME)
  if (!listUrl || listUrl === url) throw new Error('无法由当前页推导列表页 URL')
  const page = await session.get(listUrl)
  const parsed = parseReservationList(page.html, page.url)
  if (!parsed.isList) throw new Error(`回读未到达列表页（${page.status} ${page.url}）`)
  return { page, parsed }
}

/**
 * 取消一条市川预约（纯 HTTP，按次登录，会话用完即弃）。
 * @param {string} baseUrl
 * @param {Object} record - bot 预约记录 { place, court, date, time, ... }
 * @param {Object} [deps] - 测试注入 { createSession }
 * @returns {Promise<{success:true, message:string, alreadyGone?:boolean} |
 *                    {success:false, kind:'business'|'technical', message:string}>}
 */
async function cancelReservationViaHttp(baseUrl, record, deps = {}) {
  if (!baseUrl) return { success: false, kind: 'business', message: 'ICHIKAWA_BASE_URL 未配置' }
  if (!process.env.USER_ID || !process.env.PASSWORD) {
    return { success: false, kind: 'business', message: 'USER_ID / PASSWORD 未配置' }
  }
  try {
    // 1. 登录 → 预约列表，定位目标行
    const { session, listPage } = await openReservationList(baseUrl, deps)
    const first = parseReservationList(listPage.html, listPage.url)
    const row = matchReservation(first.rows, record)
    if (!row) {
      const loose = findLooseReservations(first.rows, record)
      if (loose.length > 0) {
        const suspects = loose.map(r => `${r.place || '?'}/${r.court || '?'}`).join('、')
        console.log(`[ichikawa] 取消预约：严格定位落空但同日同时段有 ${loose.length} 条疑似行（${suspects}），取消未执行（${record.place} ${record.date} ${record.time}）`)
        return {
          success: false, kind: 'technical',
          message: `未在官网定位到该预约（同日同时段有 ${loose.length} 条疑似预约：${suspects}），取消未执行`
        }
      }
      console.log(`[ichikawa] 取消预约：官网列表已无此预约，视为已取消（${record.place} ${record.date} ${record.time}）`)
      return { success: true, alreadyGone: true, message: '官网预约列表已无此预约（可能已在官网取消）' }
    }
    if (row.cancelDisabled) {
      return {
        success: false, kind: 'business',
        message: '官网不允许取消该预约（已过取消期限或会产生取消费用，请联系场馆）'
      }
    }

    // 2. 点行内「取消」切换按钮（浏览器语义：h_ 翻 True + 按钮作为
    // 提交者回发）。落点还是列表页 → 再按 Forward 进确认页；落点
    // 已是别的页 → 视作已进确认步。
    let page = await session.postForm(listPage, { [row.hiddenName]: 'True' }, { name: row.cancelName, value: '取消' })
    if ((page.url || '').includes(LIST_PAGE_NAME)) {
      const again = parseReservationList(page.html, page.url)
      const row2 = matchReservation(again.rows, record)
      if (!row2) {
        return { success: false, kind: 'technical', message: '点击取消后目标预约从列表消失，无法确认状态，未继续提交（请勿重复操作，系统将自动对账）' }
      }
      page = await session.postForm(page, { ...FORWARD, [row2.hiddenName]: 'True' }, null)
      if ((page.url || '').includes(LIST_PAGE_NAME)) {
        return { success: false, kind: 'technical', message: '提交取消选择后仍停留在列表页，取消未执行' }
      }
    }

    // 3. 确认页：找「取消」执行按钮并提交。识别不了结构 → 技术
    // 失败、绝不乱提交（确认页未实测观测，见文件头）。
    const confForm = extractForm(parseHtml(page.html))
    const execBtn = findConfirmExecuteButton(confForm)
    if (!execBtn) {
      return {
        success: false, kind: 'technical',
        message: `取消确认页结构不符合预期（${page.url}），未提交`
      }
    }
    const overrides = execBtn.toggle ? { [`h_${execBtn.name}`]: 'True' } : {}
    page = await session.postForm(page, overrides, { name: execBtn.name, value: execBtn.value })
    const errLine = pickSiteError(page.html)
    if (errLine && findConfirmExecuteButton(extractForm(parseHtml(page.html)))) {
      // 还停在带执行按钮的确认页且有错误文案 = 站点拒绝执行
      return { success: false, kind: 'business', message: `官网拒绝取消: ${errLine}` }
    }

    // 4. 回读验证：目标行必须已从列表消失（唯一的成功判据）
    let verify
    try {
      verify = await refetchListInSession(session, page)
    } catch (e) {
      // 同会话直达失败 → 重走一遍登录链回读
      const again = await openReservationList(baseUrl, deps)
      verify = { page: again.listPage, parsed: parseReservationList(again.listPage.html, again.listPage.url) }
    }
    if (matchReservation(verify.parsed.rows, record)) {
      return { success: false, kind: 'technical', message: '官网列表仍显示该预约，取消未生效' }
    }
    console.log(`[ichikawa] 取消预约成功并已回读验证: ${record.place} ${record.date} ${record.time}`)
    return { success: true, message: `已取消: ${record.place} ${record.date} ${record.time}` }
  } catch (e) {
    return { success: false, kind: e.kind || 'technical', message: `取消流程异常: ${e.message}` }
  }
}

module.exports = {
  LIST_PAGE_NAME,
  normDigits,
  normText,
  recordWindowMinutes,
  cellWindowMinutes,
  cellDateIso,
  courtNumberKey,
  parseReservationList,
  matchReservation,
  findLooseReservations,
  pickSiteError,
  findConfirmExecuteButton,
  openReservationList,
  cancelReservationViaHttp
}
