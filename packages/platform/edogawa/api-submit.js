/**
 * Edogawa 申请明细「API 直提」（放号/停驻会话路径专用，ADDITIVE）
 *
 * 背景：放号路径原先到达详情页后用 UI 驱动填表（fillApplyDetail）+ 点申込
 * （submitApply）。2026-11-12 首次放号实战 23 个目标只抢到 1 个，其中 6 个
 * 死在 UI 填表环节（「未找到利用人数输入框」等流程性失败，不是被抢走）。
 * 2026-11-11/12 已实测摸清详情页的服务端链路：
 *   POST /user/AvailabilityCheckApplyDetail/Validate
 *     payload = 详情页表单的 AvailabilityDetailModel.Items[i].Reservation.*
 *               字段 + __RequestVerificationToken
 *     → JSON {"Result":"Ok"}（失败带 Message / MessageId）
 *   确认弹窗（申込→はい）是纯客户端行为，没有服务端步骤。
 *   POST /user/AvailabilityCheckApplyDetail/Next
 *     payload = 同一组字段 + SelectedPurposes=1 + token 字段置 null
 *     → 跳转 ./AvailabilityCheckApplyComplete 即成功。
 * 2026-12-02 只读探针实测详情页真实结构（谷河内 2026-12-04 空位）：
 *   - 用途的模型字段是每枠的隐藏域 Items[i].Reservation.SelectedPurposes，
 *     初始值 "0"（未选）；用途选项在同枠的 Purposes[j].PurposeCode /
 *     PurposeName 隐藏域里（テニス（硬・軟式）→ code "1"）。11 月记录的
 *     「SelectedPurposes=1」就是把这个字段置为所选用途的 code。
 *   - 页面上的用途 radio 是 BootstrapVue 生成的内部名（__BVID__8 这类，
 *     每次渲染编号可变），只是模型字段的镜像，不是提交字段，payload 里剔除。
 *   - 同意条款 checkbox 的真实字段名是 AvailabilityDetailModel.IsCheckedNotes
 *     （靠 label 文案识别，不写死）。利用人数/催し物名字段在页面上各有两份
 *     同名 input（折叠区副本），浏览器会一并提交，收割照单全收、覆盖同值。
 *
 * 关于「token 字段置 null」：flow.js 里站点其余 POST（SelectFacility/Next、
 * SearchCondition、SelectDays/Next）都带一个字面字段 token='null'（字符串
 * "null"），是这个站点客户端的统一约定。本模块沿用同一约定：Next 的
 * payload 追加 token='null'；__RequestVerificationToken 本身照收割值提交，
 * 不动它（它是防伪令牌，置空只会让服务端校验失败）。
 *
 * 设计：
 * - 字段一律从详情页 HTML 运行时收割（全部命名 input/select/textarea，按
 *   浏览器表单提交语义取值），不写死除已知结构外的字段名；站点改版导致
 *   收割不全时返回 ok:false，由调用方回退 UI 路径，不硬闯。
 * - 可变字段按 UI 路径（fillApplyDetail）同样的语义覆盖：利用人数 =
 *   BOOK_PEOPLE（默认 6）、催し物名 = BOOK_EVENT_NAME（默认 テニス練習）、
 *   用途按 BOOK_PURPOSE（默认 テニス（硬・軟式））在该枠 Purposes 清单里
 *   查到 code 后写入 Items[i].Reservation.SelectedPurposes、
 *   同意条款 checkbox 置为已勾选。
 * - 本模块只被放号路径（booking.js 的 bookOneBatch）调用；日常 bookSlot
 *   的 UI 路径与匿名扫描完全不经过这里。
 */
const { decodeEntities } = require('./flow')

const DETAIL_PATH = '/user/AvailabilityCheckApplyDetail'
const AGREE_LABEL_PART = 'すべての注意事項を確認し、同意します'
const DEFAULT_PURPOSE_LABEL = 'テニス（硬・軟式）'
const DEFAULT_EVENT_NAME = 'テニス練習'
const DEFAULT_PEOPLE = '6'

// ---------- HTML 收割（纯函数，可单测） ----------

function decodeFormValue(s) {
  return decodeEntities(String(s ?? ''))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, '')
}

// 取某个标签字符串里指定属性的值（双/单引号都认）；无此属性返回 null
function attrOf(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = String(tag).match(re)
  if (!m) return null
  return decodeFormValue(m[1] !== undefined ? m[1] : m[2])
}

function hasAttr(tag, name) {
  return new RegExp(`\\b${name}(\\s*=|\\s|/?>)`, 'i').test(String(tag))
}

// 解析全部 <label>：for 关联（id → 文案）与内嵌 input（键 = id 或 name|value）
function parseLabels(html) {
  const byFor = new Map()
  const wrapped = new Map()
  const re = /<label\b[^>]*>([\s\S]*?)<\/label>/gi
  let m
  while ((m = re.exec(html)) !== null) {
    const openTag = m[0].slice(0, m[0].indexOf('>') + 1)
    const text = stripTags(m[1]).replace(/\s+/g, ' ').trim()
    const forId = attrOf(openTag, 'for')
    if (forId) byFor.set(forId, text)
    const inp = m[1].match(/<input\b[^>]*>/i)
    if (inp) {
      const id = attrOf(inp[0], 'id')
      const key = id || `${attrOf(inp[0], 'name')}|${attrOf(inp[0], 'value')}`
      if (key) wrapped.set(key, text)
    }
  }
  return { byFor, wrapped }
}

function labelForInput(tag, labels) {
  const id = attrOf(tag, 'id')
  if (id && labels.byFor.has(id)) return labels.byFor.get(id)
  if (id && labels.wrapped.has(id)) return labels.wrapped.get(id)
  const key = `${attrOf(tag, 'name')}|${attrOf(tag, 'value')}`
  return labels.wrapped.get(key) || ''
}

/**
 * 收割详情页表单。返回：
 * {
 *   token,                 // __RequestVerificationToken 的值（无则 null）
 *   entries: [[name, value], ...],  // 按浏览器提交语义得到的有序字段
 *   radioGroups: { name: [{ value, label, checked }] },
 *   agreement: { name, value } | null,  // 同意条款 checkbox
 *   numberFields: [name],  // *.Reservation.Number
 *   contentFields: [name], // *.ObjectContents[1].Content
 *   hasReservationFields,  // 是否含 AvailabilityDetailModel.Items[*].Reservation.*
 * }
 */
function parseDetailForm(html) {
  const text = String(html || '')
  const labels = parseLabels(text)
  const entries = []
  const radioGroups = {}
  const checkboxes = []
  let token = null

  const inputRe = /<input\b[^>]*>/gi
  let m
  while ((m = inputRe.exec(text)) !== null) {
    const tag = m[0]
    const name = attrOf(tag, 'name')
    if (!name) continue
    const type = (attrOf(tag, 'type') || 'text').toLowerCase()
    const value = attrOf(tag, 'value')
    if (name === '__RequestVerificationToken' && token === null) token = value
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue
    if (type === 'radio') {
      const opt = { value: value ?? 'on', label: labelForInput(tag, labels), checked: hasAttr(tag, 'checked') }
      if (!radioGroups[name]) radioGroups[name] = []
      radioGroups[name].push(opt)
      if (opt.checked) entries.push([name, opt.value])
      continue
    }
    if (type === 'checkbox') {
      const rec = { name, value: value ?? 'true', label: labelForInput(tag, labels), checked: hasAttr(tag, 'checked') }
      checkboxes.push(rec)
      if (rec.checked) entries.push([name, rec.value])
      continue
    }
    entries.push([name, value ?? ''])
  }

  // <select>：取 selected 的 option（无则第一个）
  const selectRe = /<select\b[^>]*>([\s\S]*?)<\/select>/gi
  while ((m = selectRe.exec(text)) !== null) {
    const openTag = m[0].slice(0, m[0].indexOf('>') + 1)
    const name = attrOf(openTag, 'name')
    if (!name) continue
    const optRe = /<option\b[^>]*>/gi
    let om
    let first = null
    let chosen = null
    while ((om = optRe.exec(m[1])) !== null) {
      const v = attrOf(om[0], 'value') ?? ''
      if (first === null) first = v
      if (hasAttr(om[0], 'selected')) chosen = v
    }
    entries.push([name, chosen ?? first ?? ''])
  }

  // <textarea>：取文本内容
  const taRe = /<textarea\b[^>]*>([\s\S]*?)<\/textarea>/gi
  while ((m = taRe.exec(text)) !== null) {
    const openTag = m[0].slice(0, m[0].indexOf('>') + 1)
    const name = attrOf(openTag, 'name')
    if (!name) continue
    entries.push([name, decodeFormValue(m[1])])
  }

  const names = entries.map(([k]) => k)
  const agreementCb = checkboxes.find(c => (c.label || '').includes(AGREE_LABEL_PART)) || null
  // 每枠的用途清单：Items[i].Reservation.Purposes[j].PurposeCode/PurposeName
  const purposeCodes = {}
  for (const [k, v] of entries) {
    const m = k.match(/Items\[(\d+)\]\.Reservation\.Purposes\[(\d+)\]\.(PurposeCode|PurposeName)$/)
    if (!m) continue
    if (!purposeCodes[m[1]]) purposeCodes[m[1]] = []
    const rec = purposeCodes[m[1]][Number(m[2])] || (purposeCodes[m[1]][Number(m[2])] = {})
    if (m[3] === 'PurposeCode') rec.code = v
    else rec.name = v
  }
  for (const idx of Object.keys(purposeCodes)) {
    purposeCodes[idx] = purposeCodes[idx].filter(r => r && (r.code != null || r.name != null))
  }
  return {
    token,
    entries,
    radioGroups,
    purposeCodes,
    agreement: agreementCb ? { name: agreementCb.name, value: agreementCb.value } : null,
    numberFields: names.filter(k => /\.Reservation\.Number$/.test(k)),
    contentFields: names.filter(k => /\.ObjectContents\[1\]\.Content$/.test(k)),
    hasReservationFields: names.some(k => k.startsWith('AvailabilityDetailModel.Items[') && k.includes('.Reservation.'))
  }
}

/**
 * 由收割结果构造 Validate / Next 两个 payload（URLSearchParams）。
 * opts: { people, eventName, purposeLabel }（缺省与 UI 路径一致）。
 * 收割不全（无 token / 无利用人数 / 无同意条款 / 无 Reservation 字段）时
 * 返回 { ok:false, reason }，调用方应回退 UI 路径。
 */
function buildPayloads(harvest, opts = {}) {
  const people = opts.people != null ? String(opts.people) : DEFAULT_PEOPLE
  const eventName = opts.eventName || DEFAULT_EVENT_NAME
  const purposeLabel = opts.purposeLabel || DEFAULT_PURPOSE_LABEL

  const problems = []
  if (!harvest || !harvest.token) problems.push('未收割到 __RequestVerificationToken')
  if (!harvest || !harvest.numberFields || harvest.numberFields.length === 0) problems.push('未收割到利用人数字段（.Reservation.Number）')
  if (!harvest || !harvest.agreement) problems.push('未收割到同意条款 checkbox')
  if (!harvest || !harvest.hasReservationFields) problems.push('未收割到 Reservation 字段')
  if (problems.length) return { ok: false, reason: problems.join('；'), problems }

  // 用途 code 解析（每枠独立）：优先该枠 Purposes 清单里 PurposeName 命中
  // purposeLabel 的那条的 PurposeCode；清单缺失时退而用 radio 选项里
  // label 命中的值（各枠共用）。都查不到 → 不动 SelectedPurposes 原值。
  const radioHit = Object.values(harvest.radioGroups || {})
    .flat()
    .find(o => (o.label || '').includes(purposeLabel))
  const purposeCodeByItem = new Map()
  for (const [k] of harvest.entries) {
    const m = k.match(/Items\[(\d+)\]\.Reservation\.SelectedPurposes$/)
    if (!m || purposeCodeByItem.has(m[1])) continue
    const list = (harvest.purposeCodes && harvest.purposeCodes[m[1]]) || []
    const hit = list.find(r => (r.name || '').includes(purposeLabel))
    if (hit && hit.code != null) purposeCodeByItem.set(m[1], String(hit.code))
    else if (radioHit) purposeCodeByItem.set(m[1], String(radioHit.value))
  }

  const agree = harvest.agreement
  let agreeEmitted = false
  const entries = []
  for (const [k, v] of harvest.entries) {
    // BootstrapVue 内部镜像字段（__BVID__*）不是提交字段，剔除
    if (k.startsWith('__BVID__')) continue
    // 同意条款：必须与真实浏览器提交的顺序一致——checkbox 的值在前、
    // 隐藏域的 false 在后。ASP.NET 标量绑定取同名字段的第一个值；若把
    // true 追加到 payload 末尾，排在前面的 false 会被读成「未同意」，
    // Validate 直接业务拒绝（2026-12-02 首次真实实测 E-203-000044）。
    // 所以在该字段第一次出现的位置就地写入 checkbox 的值，后续同名
    // 条目（隐藏域副本）原样保留；收割里只有隐藏域一份时就原地改成 true。
    if (k === agree.name) {
      if (!agreeEmitted) { entries.push([k, agree.value]); agreeEmitted = true }
      else entries.push([k, v])
      continue
    }
    if (/\.Reservation\.Number$/.test(k)) { entries.push([k, people]); continue }
    if (/\.ObjectContents\[1\]\.Content$/.test(k)) { entries.push([k, eventName]); continue }
    const sp = k.match(/Items\[(\d+)\]\.Reservation\.SelectedPurposes$/)
    if (sp && purposeCodeByItem.has(sp[1])) { entries.push([k, purposeCodeByItem.get(sp[1])]); continue }
    entries.push([k, v])
  }
  // 收割条目里完全没有该字段（未勾选且无隐藏域副本）时，补一份 checkbox 的值
  if (!agreeEmitted) entries.push([agree.name, agree.value])

  const validate = new URLSearchParams()
  for (const [k, v] of entries) validate.append(k, v)

  const next = new URLSearchParams()
  for (const [k, v] of entries) next.append(k, v)
  next.set('token', 'null') // 站点统一约定，见文件头注释

  return {
    ok: true,
    validate,
    next,
    meta: {
      fieldCount: entries.length,
      itemCount: new Set(harvest.numberFields.map(k => (k.match(/Items\[(\d+)\]/) || [])[1])).size,
      purposeMatched: purposeCodeByItem.size > 0,
      purposeGroups: purposeCodeByItem.size
    }
  }
}

// Validate 响应解析：站点有双重 JSON 编码的先例（SelectDays/Next），两种都认
function parseValidateResponse(text) {
  const raw = String(text || '')
  let obj = null
  try { obj = JSON.parse(raw) } catch { /* 非 JSON */ }
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj) } catch { obj = null }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, result: null, message: `Validate 响应无法解析: ${raw.slice(0, 120)}` }
  }
  const info = obj.Information
  const message = (info && (info.Message || info.MessageId)) || obj.Message || obj.MessageId || ''
  return {
    ok: obj.Result === 'Ok',
    result: obj.Result || null,
    message: String(message).slice(0, 200)
  }
}

function isCompleteUrl(url) {
  return String(url || '').includes('AvailabilityCheckApplyComplete')
}

// ---------- 提交编排（非纯函数：走调用方给的 req + 当前详情页） ----------

/**
 * API 直提一次申请。
 * @param {Function} req - booking.js 的 createReq 产物（同 context，共享 cookie）
 * @param {Page} page - 当前停在详情页的页面（只读它的 HTML，不驱动表单）
 * @param {Object} platformConfig - BOOK_PEOPLE / BOOK_EVENT_NAME / BOOK_PURPOSE
 * @returns {Promise<{ok:true, completeUrl:string} | {ok:false, stage:string, message:string}>}
 *   stage: harvest | validate | next | exception —— 任一失败都可安全回退 UI 路径
 *   （失败时页面仍停在详情页，未产生提交；Next 已发出但结果不明的情况与 UI
 *   路径的「结果无法确认」同级，后续由官网预约同步对账兜底）。
 */
async function submitViaApi({ req, page, platformConfig = {} }) {
  try {
    const html = await page.content()
    const harvest = parseDetailForm(html)
    const built = buildPayloads(harvest, {
      people: platformConfig.BOOK_PEOPLE != null ? String(platformConfig.BOOK_PEOPLE) : undefined,
      eventName: platformConfig.BOOK_EVENT_NAME || undefined,
      purposeLabel: platformConfig.BOOK_PURPOSE || undefined
    })
    if (!built.ok) return { ok: false, stage: 'harvest', message: built.reason }
    console.log(`[edogawa] API 直提：收割字段 ${built.meta.fieldCount} 个（利用枠 ${built.meta.itemCount}，用途${built.meta.purposeMatched ? `命中 ${built.meta.purposeGroups} 组` : '未命中，保持页面原值'}），发 Validate`)

    const vRes = await req(`${DETAIL_PATH}/Validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.validate.toString()
    })
    const vStatus = typeof vRes.status === 'function' ? vRes.status() : 0
    const vText = await vRes.text()
    if (vStatus >= 400) {
      return { ok: false, stage: 'validate', message: `Validate HTTP ${vStatus}: ${vText.slice(0, 120)}` }
    }
    const v = parseValidateResponse(vText)
    if (!v.ok) {
      return { ok: false, stage: 'validate', message: `Validate 未通过（Result=${v.result || '?'}）${v.message ? ': ' + v.message : ''}` }
    }

    const nRes = await req(`${DETAIL_PATH}/Next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.next.toString()
    })
    const finalUrl = typeof nRes.url === 'function' ? nRes.url() : ''
    if (isCompleteUrl(finalUrl)) {
      return { ok: true, completeUrl: finalUrl }
    }
    const nStatus = typeof nRes.status === 'function' ? nRes.status() : 0
    const nText = await nRes.text().catch(() => '')
    const snippet = stripTags(nText).replace(/\s+/g, ' ').trim().slice(0, 150)
    return {
      ok: false,
      stage: 'next',
      message: `Next 后未到达完成页（HTTP ${nStatus || '?'}，url=${finalUrl || '未知'}）${snippet ? ': ' + snippet : ''}`
    }
  } catch (e) {
    return { ok: false, stage: 'exception', message: e.message }
  }
}

module.exports = {
  DETAIL_PATH,
  parseDetailForm,
  buildPayloads,
  parseValidateResponse,
  isCompleteUrl,
  submitViaApi
}
