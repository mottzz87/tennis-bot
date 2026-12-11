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
 *
 * 2026-12-02 追加「时间页 → 详情页」一跳的接口化（postTimeNext）与两处实测修正：
 * - 时间页（AvailabilityCheckApplySelectTime）是 Vue 应用，「次へ進む」不是
 *   表单提交，而是 next() 方法：new FormData(document.forms.myform) +
 *   append('token', 'null')（页面无 recaptcha，token 恒为 undefined→"null"，
 *   与站点其它 Next 的 token='null' 约定一致），axios POST
 *   AvailabilityCheckApplySelectTime/Next → JSON
 *   {"Result":"Ok","Information":"./AvailabilityCheckApplyDetail"}，
 *   浏览器再 GET Information 指向的详情页。只读探针（2026-12-02，谷河内
 *   2026-12-04）实测：urlencoded POST 同样被接受，返回的详情页字段结构
 *   与浏览器到达的详情页一致（Reservation 字段齐、token 有）。
 * - 收割陷阱：站点 SSR HTML 里部分 input 带 Vue 的 :value="data.…"/"model.…"
 *   绑定属性且排在真 value 之前。attrOf 若用 \b 匹配会先命中 :value 读到
 *   表达式字符串（时间页 782 个字段、详情页 13 个字段中招，含 IsSelected /
 *   Status / SelectedPurposes / PurposeName），payload 全是垃圾值，服务端
 *   500（探针 #1 实测）。attrOf/hasAttr 因此锚定「属性名前必须是空白」。
 *   浏览器 page.content() 是 hydration 后的 DOM（绑定已被 Vue 解析掉），
 *   不受影响；裸 GET 的 SSR HTML 必须靠这个锚定。
 * - 裸 GET 的详情页与 hydrated DOM 还有一处结构差异：同意条款在裸 SSR
 *   里根本不是 <input>——<b-form-checkbox> 元素本身带 name/value 属性、
 *   文本即 label，真 input 要水合后才生成（2026-12-02 活体复核实测）；
 *   parseDetailForm 因此把带 name 的 b-form-checkbox/radio 元素本身也
 *   登记为勾选框。parseLabels 另把 b-form 块当作 label 来源（防御性，
 *   覆盖内嵌 input 的变体）。hydration 后 b-form 标签会被 BootstrapVue
 *   换成真正的 label/input，两边互不干扰。
 * - Next 成功判定（第二次真实实测修正）：详情页 Next 经 context.request
 *   发出时，服务端返回的是 JSON {"Result":"Ok","Information":
 *   "./AvailabilityCheckApplyComplete"}，响应 URL 停在 /Next 不跳转。
 *   只认最终 URL 会把成功误判成失败（实测已订成却报 stage=next）。判定
 *   改为：先解析 JSON（Result=Ok 且 Information 含完成页路径 → 成功，
 *   completeUrl 按站点约定把 Information 解析到 /user/ 下再 absolutize），
 *   不命中再退回 URL 判定。
 */
const { decodeEntities, normalizeName } = require('./flow')

const DETAIL_PATH = '/user/AvailabilityCheckApplyDetail'
const TIME_NEXT_PATH = '/user/AvailabilityCheckApplySelectTime/Next'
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

// 取某个标签字符串里指定属性的值（双/单引号都认）；无此属性返回 null。
// 属性名锚定「前一个字符是空白或行首」：站点 SSR HTML 里有 Vue 的
// :value="data.…"/"model.…" 绑定属性排在真 value 之前，用 \b 匹配会先
// 命中 :value 读到表达式字符串（2026-12-02 探针 #1 因此 POST 时间页 500）。
function attrOf(tag, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = String(tag).match(re)
  if (!m) return null
  return decodeFormValue(m[1] !== undefined ? m[1] : m[2])
}

function hasAttr(tag, name) {
  return new RegExp(`(?:^|\\s)${name}(\\s*=|\\s|/?>)`, 'i').test(String(tag))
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
  // 防御性：若某页面的 <b-form-checkbox> 块内嵌了真 input（无 <label>
  // 元素），把块文本也当作 label 来源（按 input 的 id 与 name|value 双键
  // 登记，与 labelForInput 的查找顺序对齐）。实测的详情页同意条款是元素
  // 本身带 name/value（无内嵌 input），由 parseDetailForm 直接登记；
  // hydration 后的 DOM 里没有这些标签，不会干扰。
  const bfRe = /<b-form-(?:checkbox|radio)\b[^>]*>([\s\S]*?)<\/b-form-(?:checkbox|radio)>/gi
  while ((m = bfRe.exec(html)) !== null) {
    const text = stripTags(m[1]).replace(/\s+/g, ' ').trim()
    const inp = m[1].match(/<input\b[^>]*>/i)
    if (!inp || !text) continue
    const id = attrOf(inp[0], 'id')
    if (id && !wrapped.has(id)) wrapped.set(id, text)
    const key = `${attrOf(inp[0], 'name')}|${attrOf(inp[0], 'value')}`
    if (!wrapped.has(key)) wrapped.set(key, text)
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

  // 裸 SSR 专用：<b-form-checkbox>/<b-form-radio> 元素本身带 name/value
  // 属性、文本内容即 label，真 <input> 要 Vue 水合后才生成（2026-12-02
  // 活体复核实测：同意条款 AvailabilityDetailModel.IsCheckedNotes 就是
  // 这种形态，裸 HTML 里只有它后面的 hidden false 副本是 input）。
  // 把这类元素登记为勾选框；水合 DOM 里没有 b-form 标签，不受影响。
  const bfRe = /<b-form-(checkbox|radio)\b[^>]*>([\s\S]*?)<\/b-form-\1>/gi
  while ((m = bfRe.exec(text)) !== null) {
    const openTag = m[0].slice(0, m[0].indexOf('>') + 1)
    const name = attrOf(openTag, 'name')
    if (!name) continue
    const value = attrOf(openTag, 'value') ?? 'on'
    const label = decodeFormValue(stripTags(m[2])).replace(/\s+/g, ' ').trim()
    const checked = hasAttr(openTag, 'checked')
    if (m[1].toLowerCase() === 'checkbox') {
      if (!checkboxes.some(c => c.name === name && c.value === value)) {
        checkboxes.push({ name, value, label, checked })
      }
      if (checked) entries.push([name, value])
    } else {
      if (!radioGroups[name]) radioGroups[name] = []
      if (!radioGroups[name].some(o => o.value === value)) {
        radioGroups[name].push({ value, label, checked })
      }
      if (checked) entries.push([name, value])
    }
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

// 站点响应 JSON 解析：有双重 JSON 编码的先例（SelectDays/Next），两种都认
function parseJsonLoose(text) {
  let obj = null
  try { obj = JSON.parse(String(text || '')) } catch { /* 非 JSON */ }
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj) } catch { obj = null }
  }
  return obj && typeof obj === 'object' ? obj : null
}

// 站点 { Result, Information } 响应解析（Validate / 两个 Next 共用）。
// Information 可能是对象（{Message, MessageId}）或字符串（完成页路径 /
// 错误文案），原样带回，由调用方按场景解释。
function parseResultResponse(text) {
  const obj = parseJsonLoose(text)
  if (!obj) {
    return { ok: false, result: null, information: null, message: `响应无法解析: ${String(text || '').slice(0, 120)}` }
  }
  const info = obj.Information
  const message = typeof info === 'string'
    ? info
    : (info && (info.Message || info.MessageId)) || obj.Message || obj.MessageId || ''
  return {
    ok: obj.Result === 'Ok',
    result: obj.Result || null,
    information: info ?? null,
    message: String(message).slice(0, 200)
  }
}

// Validate 响应解析（保持既有返回形状）
function parseValidateResponse(text) {
  const r = parseResultResponse(text)
  if (!r.result && !r.information && r.message.startsWith('响应无法解析')) {
    return { ok: false, result: null, message: `Validate ${r.message}` }
  }
  return { ok: r.ok, result: r.result, message: r.message }
}

function isCompleteUrl(url) {
  return String(url || '').includes('AvailabilityCheckApplyComplete')
}

// 把响应里的相对路径（./X、../X、裸文件名）解析成站点内路径（/user/...）。
// 与 flow.js / booking.js 既有的 timePath 处理约定一致。
function resolveSitePath(rel) {
  const s = String(rel || '')
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).pathname + new URL(s).search } catch { return s }
  }
  if (s.startsWith('/')) return s
  if (s.startsWith('./')) return '/user/' + s.slice(2)
  if (s.startsWith('../')) return '/user/' + s.slice(3)
  return '/user/' + s
}

// ---------- 时间页收割与选格（纯函数，可单测） ----------

// 通用表单收割：按浏览器提交语义取全部命名 input（文档序、同名保留；
// checkbox/radio 只收已勾选的；submit/button 等不收）。详情页收割
// （parseDetailForm）带 label/用途等专用逻辑，不复用这里。
function harvestFormEntries(html) {
  const entries = []
  const inputRe = /<input\b[^>]*>/gi
  let m
  while ((m = inputRe.exec(html)) !== null) {
    const tag = m[0]
    const name = attrOf(tag, 'name')
    if (!name) continue
    const type = (attrOf(tag, 'type') || 'text').toLowerCase()
    const value = attrOf(tag, 'value')
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue
    if (type === 'checkbox' || type === 'radio') {
      if (hasAttr(tag, 'checked')) entries.push([name, value ?? 'on'])
      continue
    }
    entries.push([name, value ?? ''])
  }
  // <select> / <textarea> 与 parseDetailForm 同语义（时间页实测没有，
  // 留着防站点改版）
  const selectRe = /<select\b[^>]*>([\s\S]*?)<\/select>/gi
  while ((m = selectRe.exec(html)) !== null) {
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
  const taRe = /<textarea\b[^>]*>([\s\S]*?)<\/textarea>/gi
  while ((m = taRe.exec(html)) !== null) {
    const openTag = m[0].slice(0, m[0].indexOf('>') + 1)
    const name = attrOf(openTag, 'name')
    if (!name) continue
    entries.push([name, decodeFormValue(m[1])])
  }
  return entries
}

// 时间页 SSR 模型（与 flow.parseTimePage / selectTimeCells 同一嵌入格式）
function parseTimeModel(html) {
  const m = String(html || '').match(/model: JSON\.parse\("((?:[^"\\]|\\.)*)"\)/)
  if (!m) return null
  try {
    return JSON.parse(JSON.parse(`"${m[1]}"`))
  } catch {
    return null
  }
}

/**
 * 收割时间页表单。浏览器提交的是 document.forms.myform 的 FormData，
 * 因此收割范围限定在 name="myform" 的 form 内（找不到时退回整页）。
 * 返回 { token, entries, model }（model 为 SSR 模型，解析失败为 null）。
 */
function parseTimePageForm(html) {
  const text = String(html || '')
  let scope = text
  const formRe = /<form\b[^>]*>/gi
  let m
  while ((m = formRe.exec(text)) !== null) {
    if (attrOf(m[0], 'name') === 'myform') {
      const end = text.indexOf('</form>', formRe.lastIndex)
      scope = end >= 0 ? text.slice(m.index, end) : text.slice(m.index)
      break
    }
  }
  const entries = harvestFormEntries(scope)
  let token = null
  for (const [k, v] of entries) {
    if (k === '__RequestVerificationToken') { token = v; break }
  }
  return { token, entries, model: parseTimeModel(text) }
}

// --- 选格辅助：booking.js 中 toHHMM / parseCourts / buildExpectedSchedule /
// --- courtLetter 的纯函数副本。selectTimeCells 在浏览器 DOM 里跑同一套
// --- 语义，这里的模型版必须与它对齐（测试钉住），改一处要同步另一处。

function toHHMM(timeStr) {
  const s = String(timeStr || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  const mm = s.match(/(\d{1,2})\s*[:：]?\s*(\d{2})?/)
  if (!mm) return NaN
  return Number(mm[1]) * 100 + Number(mm[2] || 0)
}

function courtLetterOf(court) {
  const name = String(court || '')
  const m1 = name.match(/([Ａ-Ｚ])(?=面)/)
  if (m1) return String.fromCharCode(m1[1].charCodeAt(0) - 0xFEE0)
  const m2 = name.match(/([A-Z])(?=面)/)
  if (m2) return m2[1]
  return name.slice(0, 1) || '?'
}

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

/**
 * 在时间页 SSR 模型上复刻 booking.js selectTimeCells 的选格判定：
 *   - 候选 = Status 'vacant' 且 [TimeFrom, TimeTo] ⊆ [start, end] 的格子；
 *   - 有 courts 拼接序列 → 逐小时按期望字母选覆盖该整小时的最大跨度格；
 *   - 无序列 → 面名精确命中（归一化）优先，否则全部候选。
 * entryNames 是收割到的字段名集合：与 DOM 版一样，只有对应 IsSelected
 * input 存在的 pick 才计入 selected。
 * 返回形状与 selectTimeCells 对齐（ok/selected/expectedCount/missing/
 * selectedCells/log），另带 picks（含 fi/ti/pi/ci 与 input 名）。
 */
function selectModelCells(model, slotData, entryNames) {
  const startH = toHHMM(slotData && slotData.start)
  const endH = toHHMM(slotData && slotData.end)
  const courtNorm = normalizeName(slotData && slotData.court)
  const expected = buildExpectedSchedule(startH, endH, parseCourts(slotData && slotData.courts))
  const list = (model && model.AvailabilityTime && model.AvailabilityTime.FacilityList) || []
  const spanOf = c => Number(c.TimeTo) - Number(c.TimeFrom)
  const candidates = []
  for (let fi = 0; fi < list.length; fi++) {
    const tables = list[fi].Tables || []
    for (let ti = 0; ti < tables.length; ti++) {
      const places = tables[ti].Places || []
      for (let pi = 0; pi < places.length; pi++) {
        const p = places[pi]
        const placeNorm = normalizeName(p.ObjectName)
        const cells = p.Cells || []
        for (let ci = 0; ci < cells.length; ci++) {
          const c = cells[ci]
          if (c.Status !== 'vacant') continue
          if (Number(c.TimeFrom) < startH || Number(c.TimeTo) > endH) continue
          candidates.push({ fi, ti, pi, ci, c, placeNorm, letter: courtLetterOf(p.ObjectName) })
        }
      }
    }
  }

  const pick = []
  const missing = []
  if (expected) {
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
    const exacts = candidates.filter(e => courtNorm && e.placeNorm === courtNorm)
    pick.push(...(exacts.length ? exacts : candidates))
  }

  let selected = 0
  const log = []
  const picks = pick.map(e => {
    const name = `AvailabilityTime.FacilityList[${e.fi}].Tables[${e.ti}].Places[${e.pi}].Cells[${e.ci}].IsSelected`
    const has = !entryNames || entryNames.has(name)
    if (has) { selected++; log.push(`${e.letter} ${e.c.TimeFrom}-${e.c.TimeTo}`) }
    return { ...e, name }
  })
  const selectedCells = pick.map(e => ({ letter: e.letter, from: Number(e.c.TimeFrom), to: Number(e.c.TimeTo) }))
  return {
    ok: selected > 0,
    selected,
    expectedCount: expected ? Object.keys(expected).length : 0,
    missing,
    selectedCells,
    log,
    picks
  }
}

/**
 * 由时间页收割结果构造 SelectTime/Next 的 payload（URLSearchParams）：
 * 收割条目原样 + 目标格子的 IsSelected 置 'True' + token='null'
 * （Vue next() 的 append，见文件头注释）。
 * 收割不全（无 token / 无 SSR 模型 / 无 IsSelected 字段）→
 * { ok:false, kind:'harvest' }；选格不完整（勾不上或拼接缺格）→
 * { ok:false, kind:'select' }，由调用方回退浏览器链做权威分类
 * （尚未开放 / 已被约满），不在这里硬判。
 */
function buildTimeNextPayload(harvest, slotData) {
  const problems = []
  if (!harvest || !harvest.token) problems.push('未收割到 __RequestVerificationToken')
  if (!harvest || !harvest.model) problems.push('未收割到时间页 SSR 模型')
  const entryNames = new Set((harvest && harvest.entries ? harvest.entries : []).map(([k]) => k))
  if (![...entryNames].some(k => k.endsWith('.IsSelected'))) problems.push('未收割到 IsSelected 字段')
  if (problems.length) return { ok: false, kind: 'harvest', reason: problems.join('；'), problems }

  const sel = selectModelCells(harvest.model, slotData, entryNames)
  const complete = sel.ok && (sel.expectedCount === 0 || sel.selected === sel.expectedCount)
  if (!complete) {
    return {
      ok: false,
      kind: 'select',
      reason: sel.selected === 0
        ? '未找到匹配的空闲时段'
        : `时段勾选不完整（${sel.selected}/${sel.expectedCount}）`,
      selection: sel
    }
  }

  const pickNames = new Set(sel.picks.filter(p => entryNames.has(p.name)).map(p => p.name))
  const payload = new URLSearchParams()
  for (const [k, v] of harvest.entries) {
    payload.append(k, pickNames.has(k) ? 'True' : v)
  }
  payload.append('token', 'null')
  return {
    ok: true,
    payload,
    selection: sel,
    meta: {
      fieldCount: harvest.entries.length,
      selected: sel.selected,
      expectedCount: sel.expectedCount,
      selectedCells: sel.selectedCells
    }
  }
}

// ---------- 提交编排（非纯函数：走调用方给的 req + 当前详情页） ----------

/**
 * API 直提一次申请。详情页 HTML 两个来源等价：
 *   { req, page } —— 浏览器已停在详情页，读 page.content()（hydrated DOM）；
 *   { req, html } —— postTimeNext 经 HTTP 拿到的详情页（SSR HTML）。
 * @param {Function} req - booking.js 的 createReq 产物（同 context，共享 cookie）
 * @param {Page} [page] - 当前停在详情页的页面（只读它的 HTML，不驱动表单）
 * @param {string} [html] - 详情页 HTML（与 page 二选一，优先）
 * @param {Object} platformConfig - BOOK_PEOPLE / BOOK_EVENT_NAME / BOOK_PURPOSE
 * @returns {Promise<{ok:true, completeUrl:string} | {ok:false, stage:string, kind:string, message:string}>}
 *   返回值另带附加字段 timings { validateMs, nextMs }（毫秒，未达阶段为
 *   null），供日常路径计时汇总用；既有调用方忽略即可。
 *   stage: harvest | validate | next | exception。
 *   kind: business | technical —— 供 bookOneBatch 决定是否回退 UI：
 *   只有 next 阶段收到官网可解析的 Result 非 Ok（明确业务拒绝）才是
 *   business：Validate 已通过说明申请数据本身没问题，Next 被拒只能是
 *   可用性/数量类业务规则，UI 提交同一申请必然同拒，不回退。其余失败
 *   （harvest 不全、validate 被拒、5xx/响应不可解析、异常）都是
 *   technical，照旧回退 UI 路径（失败时页面仍停在详情页，未产生提交；
 *   Next 已发出但结果不明的情况与 UI 路径的「结果无法确认」同级，
 *   后续由官网预约同步对账兜底）。
 */
async function submitViaApi({ req, page, html: htmlArg, platformConfig = {}, dryRun = false }) {
  // 分段计时（毫秒）：随返回值带出 timings { validateMs, nextMs }（未达
  // 阶段为 null），仅供日常路径打一行计时汇总用；放号链忽略此附加字段，
  // 本函数的判定/请求行为不因此改变。
  const timings = { validateMs: null, nextMs: null }
  let validateStartedAt = 0
  let nextStartedAt = 0
  try {
    const html = htmlArg != null ? String(htmlArg) : await page.content()
    const harvest = parseDetailForm(html)
    const built = buildPayloads(harvest, {
      people: platformConfig.BOOK_PEOPLE != null ? String(platformConfig.BOOK_PEOPLE) : undefined,
      eventName: platformConfig.BOOK_EVENT_NAME || undefined,
      purposeLabel: platformConfig.BOOK_PURPOSE || undefined
    })
    if (!built.ok) return { ok: false, stage: 'harvest', kind: 'technical', message: built.reason, timings }
    console.log(`[edogawa] API 直提：收割字段 ${built.meta.fieldCount} 个（利用枠 ${built.meta.itemCount}，用途${built.meta.purposeMatched ? `命中 ${built.meta.purposeGroups} 组` : '未命中，保持页面原值'}），发 Validate`)

    validateStartedAt = Date.now()
    const vRes = await req(`${DETAIL_PATH}/Validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.validate.toString()
    })
    const vStatus = typeof vRes.status === 'function' ? vRes.status() : 0
    const vText = await vRes.text()
    timings.validateMs = Date.now() - validateStartedAt
    if (vStatus >= 400) {
      return { ok: false, stage: 'validate', kind: 'technical', message: `Validate HTTP ${vStatus}: ${vText.slice(0, 120)}`, timings }
    }
    const v = parseValidateResponse(vText)
    if (!v.ok) {
      // validate 阶段被拒可能是我方载荷问题（字段顺序/取值），UI 用真实
      // 表单交互有机会成功 → 一律 technical、回退 UI（2026-12-02 同意
      // 条款顺序 bug 的 E-203-000044 就是这一类）。
      return { ok: false, stage: 'validate', kind: 'technical', message: `Validate 未通过（Result=${v.result || '?'}）${v.message ? ': ' + v.message : ''}`, timings }
    }

    // 演练（DRY_RUN，用户 2026-12-11 硬约束）：Validate 通过即停，
    // 绝不发最后提交 Next。kind='dry-run' 供调用方识别并禁止一切回退提交。
    if (dryRun) {
      console.log('[edogawa] 演练 DRY_RUN：Validate 通过，最后一步之前停下，未提交')
      return { ok: false, dryRun: true, stage: 'dry-run', kind: 'dry-run', message: '演练：Validate 通过，未提交', timings }
    }
    nextStartedAt = Date.now()
    const nRes = await req(`${DETAIL_PATH}/Next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.next.toString()
    })
    const finalUrl = typeof nRes.url === 'function' ? nRes.url() : ''
    const nStatus = typeof nRes.status === 'function' ? nRes.status() : 0
    const nText = await nRes.text().catch(() => '')
    timings.nextMs = Date.now() - nextStartedAt
    // 成功判定（2026-12-02 第二次实测修正）：经 context.request 发出的
    // Next 返回 JSON {"Result":"Ok","Information":"./AvailabilityCheck-
    // ApplyComplete"}，响应 URL 停在 /Next 不跳转——先按 JSON 判；
    // JSON 不命中再退回「最终 URL 落到完成页」的重定向形态判定。
    // Information 的相对路径以 /user/ 为基准（与 SelectDays/SelectTime
    // 两个 Next 的 MessageId/Information 约定一致，浏览器在详情页上
    // locationRedirect 也是这个结果）——不能相对 POST 端点
    // （…/AvailabilityCheckApplyDetail/Next）解析，那样会多套一层路径。
    const parsed = parseResultResponse(nText)
    if (parsed.ok && typeof parsed.information === 'string' && isCompleteUrl(parsed.information)) {
      let completeUrl = resolveSitePath(parsed.information)
      try {
        if (finalUrl) completeUrl = new URL(completeUrl, finalUrl).href
      } catch { /* 保持站点路径 */ }
      return { ok: true, completeUrl, timings }
    }
    if (isCompleteUrl(finalUrl)) {
      return { ok: true, completeUrl: finalUrl, timings }
    }
    const snippet = stripTags(nText).replace(/\s+/g, ' ').trim().slice(0, 150)
    // 失败分类（bookOneBatch 据此决定是否回退 UI）：响应里有可解析的
    // 站点 Result 且非 Ok = 官网明确业务拒绝。Validate 已通过说明申请
    // 数据本身没问题，Next 被拒只能是可用性/数量类业务规则，UI 提交
    // 同一申请必然同拒（2026-12-02 Variant C 模拟实测：数量超限
    // 「同一時間帯で予約可能な数量を超えているため」被拒后回退 UI 同错
    // 再拒，整单白耗约 24 秒）→ kind:'business'，不回退。
    // 其余形态（5xx、响应不可解析、Result=Ok 但去向不明）都是技术性
    // 失败 → kind:'technical'，照旧回退 UI。
    if (parsed.result !== null && !parsed.ok) {
      const detail = parsed.message || snippet
      return {
        ok: false,
        stage: 'next',
        kind: 'business',
        message: `Next 被官网业务拒绝（Result=${parsed.result}）${detail ? ': ' + detail : ''}`,
        timings
      }
    }
    return {
      ok: false,
      stage: 'next',
      kind: 'technical',
      message: `Next 后未到达完成页（HTTP ${nStatus || '?'}，url=${finalUrl || '未知'}）${snippet ? ': ' + snippet : ''}`,
      timings
    }
  } catch (e) {
    // 异常中断时把已开始未落数的段补上（耗时真实发生过，计时行要看得见）
    if (validateStartedAt && timings.validateMs == null) timings.validateMs = Date.now() - validateStartedAt
    if (nextStartedAt && timings.nextMs == null) timings.nextMs = Date.now() - nextStartedAt
    return { ok: false, stage: 'exception', kind: 'technical', message: e.message, timings }
  }
}

/**
 * 时间页 → 详情页一跳的接口化（放号路径专用）：GET 时间页 → 收割选格 →
 * POST SelectTime/Next → 按 Information GET 详情页，返回详情页 HTML
 * 供 submitViaApi({ html }) 继续。全程只翻页、不落单（预订发生在
 * 详情页 Next），失败带 stage 返回、绝不抛异常打断批量：
 *   stage: fetch（时间页取不到/登录页）| harvest（收割不全）|
 *          select（选格不完整）| next（Next 被拒）| detail（详情页
 *          拿不到/结构不对）| exception
 * @param {Function} req - createReq 产物（与浏览器同 context，会话已登录）
 * @param {string} timeUrl - 时间页地址（绝对 URL 或 /user/... 路径）
 * @param {Object} slot - 目标时段 { place, court, date, start, end, courts }
 * @returns {Promise<{ok:true, html:string, detailUrl:string, meta:Object} |
 *                    {ok:false, stage:string, message:string}>}
 */
async function postTimeNext({ req, timeUrl, slot }) {
  try {
    let timePath = String(timeUrl || '')
    if (/^https?:\/\//i.test(timePath)) {
      try {
        const u = new URL(timePath)
        timePath = u.pathname + u.search
      } catch { /* 保持原值 */ }
    }
    if (!timePath) return { ok: false, stage: 'fetch', message: '时间页地址为空' }

    const tRes = await req(timePath)
    const tStatus = typeof tRes.status === 'function' ? tRes.status() : 0
    const timeHtml = await tRes.text()
    const tFinalUrl = typeof tRes.url === 'function' ? tRes.url() : ''
    if (tStatus >= 400) {
      return { ok: false, stage: 'fetch', message: `时间页 HTTP ${tStatus}` }
    }
    if (/UserLoginInputModel/.test(timeHtml) || /\/Login/i.test(tFinalUrl)) {
      return { ok: false, stage: 'fetch', message: '时间页返回登录页（会话未登录或已失效）' }
    }

    const harvest = parseTimePageForm(timeHtml)
    const built = buildTimeNextPayload(harvest, slot || {})
    if (!built.ok) {
      return { ok: false, stage: built.kind || 'harvest', message: built.reason }
    }
    console.log(`[edogawa] API 时间页跳：收割字段 ${built.meta.fieldCount} 个，选格 ${built.meta.selected} 个，发 SelectTime/Next`)

    const nRes = await req(TIME_NEXT_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.payload.toString()
    })
    const nStatus = typeof nRes.status === 'function' ? nRes.status() : 0
    const nText = await nRes.text().catch(() => '')
    if (nStatus >= 400) {
      const snippet = stripTags(nText).replace(/\s+/g, ' ').trim().slice(0, 150)
      return { ok: false, stage: 'next', message: `SelectTime/Next HTTP ${nStatus}${snippet ? ': ' + snippet : ''}` }
    }
    const parsed = parseResultResponse(nText)
    if (!parsed.ok) {
      return {
        ok: false,
        stage: 'next',
        message: `SelectTime/Next 未通过（Result=${parsed.result || '?'}）${parsed.message ? ': ' + parsed.message : ''}`
      }
    }
    const detailPath = resolveSitePath(typeof parsed.information === 'string' ? parsed.information : '')
    if (!detailPath.includes('AvailabilityCheckApplyDetail')) {
      return { ok: false, stage: 'next', message: `SelectTime/Next 返回的 Information 不是详情页路径: ${String(parsed.information).slice(0, 120)}` }
    }

    const dRes = await req(detailPath)
    const dStatus = typeof dRes.status === 'function' ? dRes.status() : 0
    const detailHtml = await dRes.text()
    if (dStatus >= 400) {
      return { ok: false, stage: 'detail', message: `详情页 HTTP ${dStatus}` }
    }
    if (!parseDetailForm(detailHtml).hasReservationFields) {
      return { ok: false, stage: 'detail', message: 'GET 详情页未含 Reservation 字段（可能是登录页或站点变动）' }
    }
    return { ok: true, html: detailHtml, detailUrl: detailPath, meta: built.meta }
  } catch (e) {
    return { ok: false, stage: 'exception', message: e.message }
  }
}

module.exports = {
  DETAIL_PATH,
  TIME_NEXT_PATH,
  parseDetailForm,
  buildPayloads,
  parseValidateResponse,
  parseResultResponse,
  isCompleteUrl,
  resolveSitePath,
  harvestFormEntries,
  parseTimePageForm,
  selectModelCells,
  buildTimeNextPayload,
  submitViaApi,
  postTimeNext
}
