/**
 * 江户川官网预约取消（纯 HTTP，按次登录）
 *
 * 探查结论（2026-12-03，osg22 只读探查，未提交任何取消）：
 * 列表页 /user/ReservationCheckList 本身就是「予約の確認・取消」页（Vue 应用）：
 *   1) 页面加载时 POST ReservationCheckList/InitReservationCheckItems
 *      （FormData: __RequestVerificationToken + Condition.IsShowOnly* = false；
 *      不带日期时站点用默认期间，Result 可能为 Warning，Information[0] 是
 *      条目数组、[1] 是卡片模板 HTML）。条目结构：
 *        { IsDelete, DisabledIsDelete, DisabledReservationChange,
 *          Reservation: { ReservationGuid, FacilityName, ObjectName,
 *            UseDate, TimeFrom(HHMM 数值), TimeTo, IsCanceled, Fee, ... },
 *          Equipments: [...], ExtraReservations: [...],
 *          DocumentDialogForUserModel: {...} }
 *   2) 每张卡有一个「取消」切换（v-model = item.IsDelete）；点「次へ進む」
 *      时页面把 IsDelete=true 的条目**全字段**按 ASP.NET 模型绑定命名
 *      序列化（ReservationCheckItems[i].<Prop> / .<Prop>[j].<Sub> /
 *      .<Prop>.<Sub>，值按 FormData 的 String() 语义字符串化），连同
 *      token 一起 POST ReservationCheckList/Next → Result=Ok 时
 *      Information 是确认页相对路径（./X 形式），浏览器整页跳转过去。
 *   3) 确认页（予約取消確認，/user/ReservationCheckCancelConfirm）再
 *      提交一次 → 予約取消完了。确认页提交形状已实测确立（2026-12-03
 *      PR #43 确诊，用户首测失败后扒真页）：页面 DOM 里只有 token 一个
 *      表单字段，条目数据在内嵌 Vue model（model: JSON.parse("...")
 *      的 ReservationCheckItems）里；onPostNext 把 token + model 条目
 *      全字段用与列表页**同一套索引序列化**POST 到
 *      ReservationCheckCancelConfirm/Next。PR #39 的初版只收割 DOM
 *      字段 → 只发了 token，服务端收到空条目回 Ok（无可取消），
 *      回读才暴露未生效——这是首测失败的根因，现已按页面事实重写。
 * 列表期间（2026-12-03 晚 PR #45 确诊，用户实测发现假成功后扒真页）：
 *   Init 的 Condition 必须照页面内嵌 model 原样带全（StartDate=当日
 *   00:00 +09:00、EndDate=null、IsShowOnly* 两个 false、IsCanceled
 *   false）。只发两个 IsShowOnly flag 时服务端走**默认期间**（实测
 *   2026-09-12～2026-12-18 共 50 条封顶），期间外的预约（如 12/21）
 *   在返回里根本不存在 → 定位落空被误判「官网已无此条」假成功
 *   （12/21 两条中招，其中 12:00 那条被同步捡回后用户再点、再假
 *   成功一次）。设施/时间/面字母的匹配口径本身无误：带全 Condition
 *   后 12/21 スポーツランド条目逐项命中。
 *   另加保险：严格定位落空时先按「同日 + 同起止分钟 + 未取消」做
 *   宽松复核，命中疑似条目一律判技术失败、绝不报已取消（见
 *   findLooseCancelCandidates）。
 * 可取消性：DisabledIsDelete === 0 才可取消。实测（2026-12-03 16:25）：
 *   过去的预约与**当天的预约**都是 2（按钮 disabled），明天起为 0 ——
 *   官网在线取消至少在当日已关闭（与「当日不可取消」的常见规则一致）。
 *   本模块提交前先查这个字段，非 0 直接定论失败，不发无谓的 Next。
 * 部分取消：不存在。取消以整条预约（一个条目）为单位；4 小时预约是
 *   一个条目，只能整条取消，无法只退前半段。
 * 费用：条目上有 ShowPenalty/PenaltyPoint（实测均为 false/null），
 *   未见取消料概念；Condition 有 IsShowOnlyPenaltyReservation 过滤，
 *   与取消收费无关。
 *
 * 约束（与日常预订同一套规矩）：
 * - 按次 HTTP 登录（与访客导航无关，这里是已登录页），会话用完即弃，
 *   不建常驻会话；日常扫描仍走游客流程，不经过这里。
 * - 取消成功必须回读列表验证目标条目已消失才算数；回读失败不谎报成功。
 * - 站点业务拒绝（Result 非 Ok / DisabledIsDelete 非 0）判 kind:'business'
 *   定论失败，message 尽量带站点原文；网络/解析等判 kind:'technical'。
 */
const { createHttpClient, performLogin } = require('./http-login')
const { parseResultResponse, resolveSitePath } = require('./api-submit')
const { courtLetterOf } = require('./reservations')

const LIST_PATH = '/user/ReservationCheckList'
const INIT_PATH = '/user/ReservationCheckList/InitReservationCheckItems'
const NEXT_PATH = '/user/ReservationCheckList/Next'

// ---------- 纯函数（可单测） ----------

// 站点 HHMM 数值（1400）→ 分钟（840）
function hhmmNumberToMinutes(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return null
  return Math.floor(v / 100) * 60 + (v % 100)
}

// bot 记录 time 'HH:MM-HH:MM' → { start, end }（分钟）；解析不了返回 null
function recordWindowMinutes(record) {
  const m = String(record?.time || '').match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/)
  if (!m) return null
  return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) }
}

// FormData.append 的值字符串化语义（与浏览器 String(value) 一致）
function formDataString(v) {
  if (v === null) return 'null'
  if (v === undefined) return 'undefined'
  if (Array.isArray(v)) {
    return v.map(x => (x !== null && typeof x === 'object' ? '[object Object]' : formDataString(x))).join(',')
  }
  if (typeof v === 'object') return '[object Object]'
  return String(v)
}

/**
 * 把一个条目按页面 onPostNext 的算法逐字序列化成表单字段（有序 pairs），
 * 条目内容原样（不改任何字段）。嵌套对象只展开一层（与页面 JS 一致：
 * Reservation.FeeApplyList 这类二层数组会被字符串化成
 * "[object Object],..."，照抄不修正——服务端模型绑定只取它认识的
 * 字段，多余/畸形字段会被忽略，与浏览器行为等价）。
 */
function serializeItemPairs(item, index = 0) {
  const pairs = []
  const prefix = `ReservationCheckItems[${index}]`
  const selected = item
  for (const prop of Object.keys(selected)) {
    const v = selected[prop]
    if (Array.isArray(v)) {
      v.forEach((row, j) => {
        if (row !== null && typeof row === 'object') {
          for (const rp of Object.keys(row)) {
            pairs.push([`${prefix}.${prop}[${j}].${rp}`, formDataString(row[rp])])
          }
        } else {
          pairs.push([`${prefix}.${prop}[${j}]`, formDataString(row)])
        }
      })
    } else if (v !== null && typeof v === 'object') {
      for (const rp of Object.keys(v)) {
        pairs.push([`${prefix}.${prop}.${rp}`, formDataString(v[rp])])
      }
    } else {
      pairs.push([`${prefix}.${prop}`, formDataString(v)])
    }
  }
  return pairs
}

/**
 * 列表页 Next 用：页面只把 IsDelete=true 的条目放进 filterLots 并重新
 * 从 0 编号；本函数对应「只选这一条」：IsDelete 强制 true，其余原样。
 */
function serializeCancelSelection(item, index = 0) {
  return serializeItemPairs({ ...item, IsDelete: true }, index)
}

/**
 * 确认页 Next 用：页面把 model 里的全部条目逐字序列化（确认页 model
 * 的条目已不带 IsDelete——选定状态由服务端会话承接，页面原样发送，
 * 本函数同样原样，不补不改）。
 */
function serializeConfirmSelection(items) {
  const pairs = []
  ;(items || []).forEach((item, i) => pairs.push(...serializeItemPairs(item, i)))
  return pairs
}

/**
 * 从确认页 HTML 提取内嵌 Vue model 的 ReservationCheckItems。
 * 页面把 model 写成 JSON.parse("<JS 字符串字面量>")（主页实例的
 * model: 一处；页眉 partial 的 :model='JSON.parse("...")' 是另一份
 * 不带 ReservationCheckItems 的 model）——逐个候选字面量按
 * JS 字符串 → JSON 文本 → 对象两段解析，取第一份带
 * ReservationCheckItems 数组的。取不到返回 null。
 */
function extractConfirmModelItems(html) {
  const text = String(html || '')
  const re = /JSON\.parse\("((?:\\.|[^"\\])*)"\)/g
  let m
  while ((m = re.exec(text)) !== null) {
    try {
      const model = JSON.parse(JSON.parse('"' + m[1] + '"'))
      if (model && Array.isArray(model.ReservationCheckItems)) {
        return model.ReservationCheckItems
      }
    } catch (e) { /* 不是目标 model，继续找下一个 */ }
  }
  return null
}

function pairsToSearchParams(pairs) {
  const body = new URLSearchParams()
  for (const [k, v] of pairs) body.append(k, v)
  return body
}

/**
 * 在官网条目里定位 bot 记录对应的那一条。匹配口径：日期 + 起止时间
 * （分钟）+ 设施名（记录 place 与站点 FacilityName 互含即可，PLACE_MAP
 * 键与站点名实测一致）+ 面字母（courtLetterOf 两边同口径）。
 * 已取消（Reservation.IsCanceled）的条目不算命中。找不到返回 null。
 */
function matchCancelItem(items, record) {
  if (!Array.isArray(items) || !record) return null
  const win = recordWindowMinutes(record)
  if (!win || !record.date) return null
  const recCourt = courtLetterOf(record.court)
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const r = it?.Reservation
    if (!r || r.IsCanceled === true) continue
    if (String(r.UseDate || '').slice(0, 10) !== record.date) continue
    if (hhmmNumberToMinutes(r.TimeFrom) !== win.start || hhmmNumberToMinutes(r.TimeTo) !== win.end) continue
    const fac = String(r.FacilityName || '')
    const place = String(record.place || '')
    if (!fac || !place || !(place === fac || place.includes(fac) || fac.includes(place))) continue
    if (recCourt && courtLetterOf(r.ObjectName) !== recCourt) continue
    return { item: it, index: i }
  }
  return null
}

/**
 * Init 的 Condition 字段（有序 pairs），照列表页内嵌 model 的默认值
 * 原样构造（2026-12-03 PR #45 扒真页确立）：StartDate = 站点当日
 * （Asia/Tokyo）00:00、EndDate = null（按 FormData String(null) 语义
 * 发字符串 'null'，与页面一致）、其余三个过滤 flag 全 false。
 * 缺 StartDate 时服务端走默认期间、期间外预约不可见（见文件头），
 * 这里一天都不许省。
 */
function siteTodayStartJst(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now)
  const get = t => parts.find(p => p.type === t)?.value
  return `${get('year')}-${get('month')}-${get('day')}T00:00:00+09:00`
}

function buildInitConditionPairs(now = new Date()) {
  return [
    ['Condition.StartDate', siteTodayStartJst(now)],
    ['Condition.EndDate', 'null'],
    ['Condition.IsShowOnlyPenaltyReservation', 'false'],
    ['Condition.IsShowOnlyCanceledReservation', 'false'],
    ['Condition.IsCanceled', 'false']
  ]
}

/**
 * 宽松复核：与记录同日 + 同起止分钟 + 未取消的条目（不看设施/面）。
 * 严格定位落空但宽松命中 → 官网明明有同日同时段的预约，只是设施/
 * 面命名口径对不上——这种情况绝不能报「已取消」，由调用方判技术
 * 失败。已取消条目不算疑似（它对取消而言就是已消失）。
 */
function findLooseCancelCandidates(items, record) {
  if (!Array.isArray(items) || !record) return []
  const win = recordWindowMinutes(record)
  if (!win || !record.date) return []
  return items.filter(it => {
    const r = it?.Reservation
    if (!r || r.IsCanceled === true) return false
    if (String(r.UseDate || '').slice(0, 10) !== record.date) return false
    return hhmmNumberToMinutes(r.TimeFrom) === win.start && hhmmNumberToMinutes(r.TimeTo) === win.end
  })
}

// 列表页 HTML → __RequestVerificationToken（真 input，属性序不定）
function extractListToken(html) {
  const text = String(html || '')
  const m = text.match(/<input\b[^>]*name="__RequestVerificationToken"[^>]*>/i)
    || text.match(/<input\b[^>]*__RequestVerificationToken[^>]*>/i)
  if (!m) return null
  const v = m[0].match(/(?:^|\s)value\s*=\s*"([^"]*)"/i) || m[0].match(/(?:^|\s)value\s*=\s*'([^']*)'/i)
  return v ? v[1] : null
}

// InitReservationCheckItems 响应 → { ok, result, items }
// Ok 与 Warning 都带条目（Warning 是未指定期间等提示，浏览器照常渲染）
function parseInitItemsResponse(text) {
  const r = parseResultResponse(text)
  if (r.result === null) return { ok: false, result: null, items: null, message: r.message }
  const info = r.information
  const items = Array.isArray(info) ? info[0] : null
  if (!Array.isArray(items)) {
    return { ok: false, result: r.result, items: null, message: '条目列表结构异常（Information[0] 非数组）' }
  }
  return { ok: true, result: r.result, items, message: r.message }
}

// 站点 Result 非 Ok 时的文案提取（Information 可能是字符串或 [标题, 文案]）
function siteRefusalMessage(r, fallback) {
  const info = r?.information
  if (typeof info === 'string' && info.trim()) return info.trim().slice(0, 200)
  if (Array.isArray(info)) {
    const strs = info.filter(x => typeof x === 'string' && x.trim())
    if (strs.length) return strs.join(' ').slice(0, 200)
  }
  return r?.message ? String(r.message).slice(0, 200) : fallback
}

/**
 * 确认页解析：提交端点（内联脚本的 axios.post）+ 内嵌 model 条目
 * （extractConfirmModelItems）。端点选取：排除已知非提交端点
 * （Init/Condition/OpenDialog/InitTerm/Error），优先含 Next 的，
 * 其次第一个候选。端点或条目任一缺失 → 由调用方判技术失败、不提交
 * （PR #43 教训：只发 token 会被服务端当空提交回 Ok，绝不能再发）。
 */
function parseConfirmPage(html) {
  const text = String(html || '')
  const posts = []
  const re = /axios\.post\(\s*["']([^"']+)["']/g
  let m
  while ((m = re.exec(text)) !== null) posts.push(m[1])
  const banned = /(InitReservationCheckItems|Condition|OpenDialog|InitTerm|Error)/i
  const candidates = posts.filter(p => !banned.test(p))
  const chosen = candidates.find(p => /next/i.test(p)) || candidates[0] || null
  return {
    items: extractConfirmModelItems(text),
    postPath: chosen ? resolveSitePath(chosen) : null,
    candidates
  }
}

// ---------- 编排（非纯函数：走 client） ----------

// GET 列表页取 token → POST Init 取条目。Ok/Warning 都算成功。
async function fetchCancelItems(client) {
  const listRes = await client.req(LIST_PATH)
  const html = await listRes.text()
  const token = extractListToken(html)
  if (!token) {
    return { ok: false, kind: 'technical', message: '预约列表页未取到 token（未登录或站点改版）' }
  }
  const body = new URLSearchParams()
  body.set('__RequestVerificationToken', token)
  for (const [k, v] of buildInitConditionPairs()) body.set(k, v)
  const res = await client.raw(INIT_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  })
  const parsed = parseInitItemsResponse(await res.text())
  if (!parsed.ok) {
    return { ok: false, kind: 'technical', message: `预约条目获取失败: ${parsed.message}` }
  }
  return { ok: true, token, items: parsed.items }
}

/**
 * 取消一条江户川预约（纯 HTTP，按次登录，会话用完即弃）。
 * @param {string} baseUrl
 * @param {Object} record - bot 预约记录 { place, court, date, time, ... }
 * @param {Object} [deps] - 测试注入 { createHttpClient, performLogin }
 * @returns {Promise<{success:true, message:string, alreadyGone?:boolean} |
 *                    {success:false, kind:'business'|'technical', message:string}>}
 */
async function cancelReservationViaHttp(baseUrl, record, deps = {}) {
  if (!baseUrl) return { success: false, kind: 'business', message: 'EDOGAWA_BASE_URL 未配置' }
  if (!process.env.EDOGAWA_USER_ID || !process.env.EDOGAWA_PASSWORD) {
    return { success: false, kind: 'business', message: 'EDOGAWA_USER_ID / EDOGAWA_PASSWORD 未配置' }
  }
  const createClient = deps.createHttpClient || createHttpClient
  const doLogin = deps.performLogin || performLogin
  const client = createClient(baseUrl)
  try {
    const login = await doLogin(client, process.env.EDOGAWA_USER_ID, process.env.EDOGAWA_PASSWORD)
    if (!login.ok) {
      return { success: false, kind: 'technical', message: `HTTP 登录未成功（${login.stage}/${login.kind}: ${login.message}）` }
    }

    // 1. 取条目并定位目标
    const first = await fetchCancelItems(client)
    if (!first.ok) return { success: false, kind: first.kind, message: first.message }
    const match = matchCancelItem(first.items, record)
    if (!match) {
      // 先宽松复核：同日同时段有未取消条目 = 官网其实有预约，只是
      // 设施/面口径没对上——判技术失败，绝不报成功（PR #45 红线：
      // 宁可失败也不能假成功，本地记录由上层保留）。
      const loose = findLooseCancelCandidates(first.items, record)
      if (loose.length > 0) {
        const suspects = loose.map(it => {
          const r = it.Reservation || {}
          return `${r.FacilityName || '?'}/${r.ObjectName || '?'}`
        }).join('、')
        console.log(`[edogawa] 取消预约：严格定位落空但同日同时段有 ${loose.length} 条疑似条目（${suspects}），取消未执行（${record.place} ${record.date} ${record.time}）`)
        return {
          success: false, kind: 'technical',
          message: `未在官网定位到该预约（同日同时段有 ${loose.length} 条疑似条目：${suspects}），取消未执行`
        }
      }
      // 幂等：官网已无此条（用户可能已在官网取消）→ 视为已取消
      console.log(`[edogawa] 取消预约：官网列表已无此预约，视为已取消（${record.place} ${record.date} ${record.time}）`)
      return { success: true, alreadyGone: true, message: '官网预约列表已无此预约（可能已在官网取消）' }
    }
    if (Number(match.item.DisabledIsDelete) !== 0) {
      return {
        success: false, kind: 'business',
        message: '官网不允许取消该预约（当日或已结束的预约不可在线取消，请联系场馆）'
      }
    }

    // 2. 列表页 Next（选中目标条目）→ 确认页
    const pairs = [['__RequestVerificationToken', first.token], ...serializeCancelSelection(match.item)]
    const nextRes = await client.raw(NEXT_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: pairsToSearchParams(pairs).toString()
    })
    const nextText = await nextRes.text()
    const nextVerdict = parseResultResponse(nextText)
    if (!nextVerdict.ok) {
      if (nextVerdict.result === null) {
        return { success: false, kind: 'technical', message: `取消 Next 响应无法解析: ${nextVerdict.message}` }
      }
      return { success: false, kind: 'business', message: `官网拒绝取消: ${siteRefusalMessage(nextVerdict, '未知原因')}` }
    }
    const confirmPath = typeof nextVerdict.information === 'string' ? resolveSitePath(nextVerdict.information) : ''
    if (!confirmPath) {
      return { success: false, kind: 'technical', message: '取消 Next 未返回确认页地址，未继续提交' }
    }

    // 3. 确认页：取本页 token + 内嵌 model 条目 → 按页面算法序列化提交
    const confRes = await client.req(confirmPath)
    const confHtml = await confRes.text()
    const conf = parseConfirmPage(confHtml)
    const confToken = extractListToken(confHtml)
    if (!conf.postPath || !conf.items || conf.items.length === 0 || !confToken) {
      return {
        success: false, kind: 'technical',
        message: `取消确认页解析失败（端点=${conf.postPath || '无'}，条目=${conf.items ? conf.items.length : '无'}，token=${confToken ? '有' : '无'}），未提交`
      }
    }
    const finPairs = [['__RequestVerificationToken', confToken], ...serializeConfirmSelection(conf.items)]
    const finRes = await client.raw(conf.postPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: pairsToSearchParams(finPairs).toString()
    })
    const finText = await finRes.text()
    const finVerdict = parseResultResponse(finText)
    if (!finVerdict.ok) {
      const location = finRes.headers && typeof finRes.headers.get === 'function' ? finRes.headers.get('location') : null
      if (!(finRes.status >= 300 && finRes.status < 400 && location && /Complete/i.test(location))) {
        if (finVerdict.result === null) {
          return { success: false, kind: 'technical', message: `取消确认提交响应无法解析（HTTP ${finRes.status}）: ${finVerdict.message}` }
        }
        return { success: false, kind: 'business', message: `官网拒绝取消: ${siteRefusalMessage(finVerdict, '未知原因')}` }
      }
    }

    // 4. 回读验证：目标条目必须已从列表消失
    const second = await fetchCancelItems(client)
    if (!second.ok) {
      return {
        success: false, kind: 'technical',
        message: '取消已提交但回读验证失败，无法确认结果（请勿重复操作，系统将自动对账）'
      }
    }
    if (matchCancelItem(second.items, record)) {
      return { success: false, kind: 'technical', message: '官网列表仍显示该预约，取消未生效' }
    }
    console.log(`[edogawa] 取消预约成功并已回读验证: ${record.place} ${record.date} ${record.time}`)
    return { success: true, message: `已取消: ${record.place} ${record.date} ${record.time}` }
  } catch (e) {
    return { success: false, kind: 'technical', message: `取消流程异常: ${e.message}` }
  }
}

module.exports = {
  LIST_PATH,
  INIT_PATH,
  NEXT_PATH,
  hhmmNumberToMinutes,
  recordWindowMinutes,
  formDataString,
  serializeItemPairs,
  serializeCancelSelection,
  serializeConfirmSelection,
  extractConfirmModelItems,
  pairsToSearchParams,
  matchCancelItem,
  siteTodayStartJst,
  buildInitConditionPairs,
  findLooseCancelCandidates,
  extractListToken,
  parseInitItemsResponse,
  siteRefusalMessage,
  parseConfirmPage,
  fetchCancelItems,
  cancelReservationViaHttp
}
