/**
 * Ichikawa 预约纯 HTTP 版（ADDITIVE：book() 优先走这里，技术失败回退浏览器）
 *
 * 链路（2026-12-05 osg22 探针 probe6 实证：浏览器复刻 book() 全链、逐页存
 * 表单与字段 diff）：
 *   1. 与扫描共用 reachTimePage（选场只传目标场地）到达时间页。
 *   2. 时间页点时段格也是纯客户端切换（与月历页同理）：字段 diff 证实只改
 *      一个隐藏字段 h_<链接id>：「  ○  」→「選択○」；时间页没有
 *      h_SelectedCnt。Forward 的 postback 依次 302 过 Wg_MenSuuShitei
 *      （人数指定，未登录时不落页）→ 落 Wg_Login.aspx。
 *   3. 登录：字段就是 txtID / txtPass（process.env.USER_ID / PASSWORD，
 *      与 login.js 同源），Forward postback 后 302 链自动过 MenSuuShitei
 *      → YusenJuni → ShousaiShinsei → 落 Wg_YoyakuKakunin.aspx（内容确认，
 *      Forward 按钮 =「申込 >>」）。全程无额外表单需要填。
 *   4. 提交前多一道浏览器版没有的保险：确认页正文须同时含目标场地、场地
 *      名、日期（YYYY/M/D）与时段（H:00～H:00，全/半角数字与空白归一后
 *      比对）；不一致直接判失败、绝不提交（浏览器版不校验、照点不误）。
 *   5. 申込：Forward postback，结果按 login.js clickApply 的原规则判定：
 *      落点 URL 不含 Wg_Login 且正文不匹配错误文案正则才算成功。
 *
 * 契约：业务性失败（时段已消失、登录失败、确认页不一致、申込被拒）返回
 * { success:false, message }，不回退（浏览器去也是同样结果）；只有技术性
 * 失败（页面结构/落点不符合预期、网络错误）才抛错，由 adapter 回退浏览
 * 器预约。配置 HTTP_BOOK=false 可整体关闭。opts.dryRun=true 时走到确认
 * 页校验为止、不提交（仅供人工测试驱动使用，adapter 不传）。
 */
'use strict'

const { reachTimePage, parseTimeGridHtml, getSkipCourtContains, _dom } = require('./http-scan')
const { parseHtml, innerText, findAll, extractForm } = _dom

const FORWARD = { __EVENTTARGET: 'ucPCFooter$btnForward', __EVENTARGUMENT: '' }
const APPLY_ERROR_RE = /(エラー|失敗|できません|満員|既に予約|既に申込|定員|エラーが発生)/

function forwardButtonValue(html) {
  const form = extractForm(parseHtml(html))
  const btn = form.fields.find(f => f.type === 'submit' && f.name === 'ucPCFooter$btnForward')
  return btn ? btn.value : null
}

function isLoginPage(page) {
  return page.url.includes('Wg_Login') || page.html.includes('name="txtID"')
}

// 全/半角数字统一 + 去空白，用于确认页正文与目标的稳健比对
function normText(s) {
  return String(s)
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, '')
}

async function bookViaHttp(baseUrl, platformConfig, slotData, opts = {}) {
  const log = opts.log || (() => {})
  const raw = slotData._raw || slotData
  const cfg = { ...platformConfig, TARGET_PLACE: [slotData.place] }
  const skip = getSkipCourtContains(cfg)
  log(`[节点] 预约开始: ${slotData.place} ${slotData.court} ${slotData.date} ${slotData.start}-${slotData.end}${opts.dryRun ? '（模拟，不提交）' : ''}`)

  // 1) 到达时间页
  const { session, page: timePage, onTimePage } = await reachTimePage(baseUrl, cfg, log)
  if (!onTimePage) {
    log('[节点] 终止: 月历页无可选日期，未到时间页')
    return { success: false, message: 'HTTP预约: 目标日期未选入时间页（空位可能已消失）' }
  }

  // 2) 在时间页定位目标时段（优先 domId，次选四要素匹配）
  const records = parseTimeGridHtml(timePage.html, skip)
  const rec = records.find(r => raw.domId && r.domId === raw.domId) ||
    records.find(r => r.place === slotData.place && r.court === slotData.court &&
      r.date === slotData.date && r.time === raw.time)
  if (!rec) {
    log(`[节点] 终止: 时间页 ${records.length} 条记录中找不到目标时段`)
    return { success: false, message: 'HTTP预约: 时间页找不到目标时段（可能已被订走）' }
  }
  const root = parseHtml(timePage.html)
  const link = findAll(root, el => el.tag === 'a' && (el.attrs.id || '') === rec.domId)[0]
  if (!link) throw new Error('HTTP预约: 时间页目标链接缺失')
  const mark = innerText(link).replace(/\s/g, '')
  if (mark !== '○' && mark !== '△') throw new Error(`HTTP预约: 时间页目标标记异常: ${mark}`)
  log(`[节点] 时间页定位目标: domId=${rec.domId} 标记=${mark}（时间页共 ${records.length} 条可订记录）`)

  // 3) 选中该时段（单字段改写）+ Forward →（未登录时）落登录页
  let page = await session.postForm(timePage, { ...FORWARD, [`h_${rec.domId}`]: `選択${mark}` }, null)
  log(`[节点] 选中时段（h_${rec.domId}=選択${mark}）+ Forward → ${page.status} ${page.url.split('/').pop()}`)

  // 4) 登录（如需要）
  if (isLoginPage(page)) {
    log('[节点] 落点是登录页，提交登录（txtID/txtPass）')
    const userId = process.env.USER_ID
    const password = process.env.PASSWORD
    if (!userId || !password) throw new Error('HTTP预约: USER_ID / PASSWORD 未配置')
    page = await session.postForm(page, { ...FORWARD, txtID: userId, txtPass: password }, null)
    log(`[节点] 登录提交后落点 → ${page.status} ${page.url.split('/').pop()}`)
    if (isLoginPage(page)) {
      return { success: false, message: 'HTTP预约: 登录失败（仍停留在登录页）' }
    }
  } else {
    log('[节点] 无需登录（已直接越过登录页）')
  }

  // 5) 必须落在申込确认页
  const fwdVal = forwardButtonValue(page.html)
  log(`[节点] 当前页 Forward 按钮 = ${JSON.stringify(fwdVal)}`)
  if (!fwdVal || !fwdVal.includes('申込')) {
    throw new Error(`HTTP预约: 未到达申込确认页（forward=${fwdVal}, url=${page.url}）`)
  }

  // 6) 确认页内容与目标一致才提交
  const text = normText(innerText(parseHtml(page.html)))
  const [y, mo, d] = String(slotData.date).split('-').map(Number)
  const startH = Number(String(slotData.start).split(':')[0])
  const endH = Number(String(slotData.end).split(':')[0])
  const expect = [
    normText(slotData.place),
    normText(slotData.court),
    `${y}/${mo}/${d}`,
    `${startH}:00～${endH}:00`
  ]
  const missing = expect.filter(e => !text.includes(e))
  log(`[节点] 确认页内容核对: 期望 [${expect.join(' | ')}] → ${missing.length === 0 ? '全部命中' : '缺失 ' + missing.join(', ')}`)
  if (missing.length > 0) {
    return { success: false, message: `HTTP预约: 确认页内容与目标不一致（缺: ${missing.join(', ')}），未提交` }
  }
  if (opts.dryRun) {
    log('[节点] 模拟终点: 已到确认页且内容一致，按 dry-run 约定不提交申込')
    return { success: true, message: 'dry-run: 已到达确认页且内容一致，未提交申込' }
  }

  // 7) 申込提交，按 clickApply 原规则判成败
  const res = await session.postForm(page, { ...FORWARD }, null)
  const resText = innerText(parseHtml(res.html))
  log(`[节点] 申込提交后落点 → ${res.status} ${res.url}`)
  if (res.url.includes('Wg_Login') || APPLY_ERROR_RE.test(resText)) {
    return { success: false, message: 'HTTP预约: 申込被拒（站点返回错误信息）' }
  }
  console.log(`[ichikawa] HTTP 预约成功落点: ${res.url}`)
  return { success: true, message: '' }
}

module.exports = { bookViaHttp }
