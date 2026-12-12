/**
 * Edogawa 纯 HTTP 登录（放号预热专用，ADDITIVE）
 *
 * 背景：放号链在 2026-12-02 已全线接口化（扫描、时间页跳、详情页直提），
 * 只剩预热登录还靠 Playwright（loginFirst：Home → 点ログイン → 填表）。
 * 登录本身其实是站点 Vue 应用的一次 axios POST，本模块把它纯 HTTP 化：
 * 预热用 HTTP 建立登录会话（cookie jar + 与 createReq 同形状的 req）；
 * 2026-12-12 起浏览器回退已取消，HTTP 登录失败直接报失败。
 * 日常 bookSlot、匿名扫描、官网同步（reservations.js）不经过这里。
 *
 * 登录机制（2026-12-02 osg22 只读探针 + 1 次真实登录实测确认）：
 *   GET /user/Home → GET /user/Login
 *     登录页是 Vue 应用：账号/密码是 <b-form-input>（name=
 *     "UserLoginInputModel.Id" / "UserLoginInputModel.Password"），裸 HTML
 *     里唯一的真 <input> 是 __RequestVerificationToken（155 字符）。
 *   POST /user/Login/Login（页面 JS：axios.post("Login/Login",
 *     FormData(document.forms.myform) + append('token', null)）
 *     页面没有 grecaptcha / sitekey，token 恒为 undefined → FormData
 *     写成字符串 "null"，与站点其它 Next 端点的 token='null' 约定一致；
 *     urlencoded 提交同样被接受（与 SelectTime/Next 探针结论一致）。
 *     → 200 JSON {"Result":"Ok","Information":"./Home"}，种下认证
 *       cookie .AspNetCore.Cookies；GET /user/Home 出现「ログアウト」
 *       即会话成立（ReservationCheckList 也可达）。
 *   Result 分类：Ok=成功；Error=业务拒绝（Information 为 [标题, 文案]
 *     数组，多为凭据/账号问题）；Warning=业务警告；InvalidRecaptcha=
 *     风控要求验证码（页面 JS 里存在该分支；正常条件下不触发——无头
 *     浏览器流程同样从不执行 recaptcha）。HTTP/响应不可解析等归技术失败。
 *
 * 会话形态：loginViaHttp 返回 { ok, session }，session.req 与 booking.js
 * createReq 的产物同形状（响应归一化为 status()/url() 函数 + text()），
 * 可直接喂 api-submit 的 postTimeNext / submitViaApi 与 flow 的导航函数。
 * session.keepAlive() 是轻量保活（GET Home 查「ログアウト」，掉线时自动
 * 重登一次），供预热停靠期替代浏览器页面的 reload 保活。
 */
const { USER_AGENT } = require('./flow')
const { parseResultResponse } = require('./api-submit')

const LOGIN_PAGE_PATH = '/user/Login'
const LOGIN_POST_PATH = '/user/Login/Login'
const HOME_PATH = '/user/Home'
const ID_FIELD = 'UserLoginInputModel.Id'
const PASSWORD_FIELD = 'UserLoginInputModel.Password'

// ---------- cookie jar（与 index.js 扫描客户端同款语义） ----------

class CookieJar {
  constructor() { this.map = new Map() }
  extract(res) {
    let list = []
    if (res && res.headers) {
      if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie() || []
      else if (typeof res.headers.get === 'function') {
        const single = res.headers.get('set-cookie')
        if (single) list = [single]
      }
    }
    for (const c of list) {
      const [pair] = String(c).split(';')
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1))
    }
  }
  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  names() {
    return [...this.map.keys()]
  }
}

/**
 * 纯 fetch 客户端：返回与 booking.js createReq 同形状的 req
 * （响应归一化为 { status(), url(), text() }，与 Playwright
 * APIResponse 对齐，api-submit/flow 可无差别使用）。
 * redirect 用 manual（与 index.js 扫描客户端一致）：跳转如实暴露给
 * 调用方（未登录访问受限页会 302 到 Login，postTimeNext 靠状态/正文
 * 双判据识别），不自动跟随。
 */
function createHttpClient(baseUrl, fetchImpl, clientOpts = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const jar = new CookieJar()
  const doFetch = fetchImpl || ((...args) => fetch(...args))
  // 请求超时（2026-12-12 复盘）：此前 fetch 无超时，放号负载下单请求能挂
  // 30s+（Playwright context.request 的默认超时）烧掉整个目标。默认 30s
  // 兜底，抢场场景由调用方传 10s。超时错误文案带 timeout，供上层分类。
  const defaultTimeoutMs = Number(clientOpts.timeoutMs) > 0 ? Number(clientOpts.timeoutMs) : 30000
  async function raw(path, opts = {}) {
    const headers = { 'User-Agent': USER_AGENT, ...(opts.headers || {}) }
    const cookie = jar.header()
    if (cookie) headers.Cookie = cookie
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : defaultTimeoutMs
    const { timeoutMs: _ignored, ...fetchOpts } = opts
    let res
    try {
      res = await doFetch(base + path, {
        ...fetchOpts,
        headers,
        redirect: 'manual',
        signal: fetchOpts.signal || AbortSignal.timeout(timeoutMs)
      })
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error(`请求超时 timeout（${timeoutMs}ms）: ${path}`)
      }
      throw e
    }
    jar.extract(res)
    return res
  }
  async function req(path, opts = {}) {
    const res = await raw(path, opts)
    const text = await res.text()
    const status = res.status
    const url = res.url || (base + path)
    return { status: () => status, url: () => url, text: async () => text }
  }
  return { req, raw, jar, baseUrl: base }
}

// ---------- 登录页收割（纯函数，可单测） ----------

// 属性读取锚定「属性名前必须是空白」：防 Vue :value/:name 绑定属性
// 抢先命中（与 api-submit attrOf 同一教训，2026-12-02 探针 #1）。
function attrOf(tag, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = String(tag).match(re)
  if (!m) return null
  return m[1] !== undefined ? m[1] : m[2]
}

function decodeHtmlEntities(s) {
  return String(s ?? '')
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
}

/**
 * 收割登录页：__RequestVerificationToken（真 <input>）+ 账号/密码字段名
 * （<b-form-input> 的 name 属性；hydration 后生成同名真 input）。
 * 返回 { token, idField, passwordField }，缺项为 null——调用方据此判
 * 收割不全（站点改版/拿到的不是登录页），不硬闯。
 */
function parseLoginForm(html) {
  const text = String(html || '')
  let token = null
  const inputRe = /<input\b[^>]*>/gi
  let m
  while ((m = inputRe.exec(text)) !== null) {
    if (attrOf(m[0], 'name') === '__RequestVerificationToken') {
      token = attrOf(m[0], 'value')
      if (token) token = decodeHtmlEntities(token)
      break
    }
  }
  let idField = null
  let passwordField = null
  const bfRe = /<b-form-input\b[^>]*>/gi
  while ((m = bfRe.exec(text)) !== null) {
    const name = attrOf(m[0], 'name')
    if (name === ID_FIELD) idField = name
    if (name === PASSWORD_FIELD) passwordField = name
  }
  // 防御：若某天站点改回真 input 承载账号/密码，按 name 兜底识别
  if (!idField || !passwordField) {
    const inRe = /<input\b[^>]*>/gi
    while ((m = inRe.exec(text)) !== null) {
      const name = attrOf(m[0], 'name')
      if (name === ID_FIELD) idField = name
      if (name === PASSWORD_FIELD) passwordField = name
    }
  }
  return { token, idField, passwordField }
}

function loginFormComplete(harvest) {
  return !!(harvest && harvest.token && harvest.idField && harvest.passwordField)
}

// ---------- 登录结果分类（纯函数，可单测） ----------

/**
 * 把登录 POST 的响应文本分类：
 *   { ok:true, information } |
 *   { ok:false, kind:'business'|'recaptcha'|'technical', result, message }
 * business = 官网明确拒绝（Error/Warning：凭据、账号状态类）；
 * recaptcha = InvalidRecaptcha（风控，单独成类便于日志定位）；
 * technical = 响应不可解析 / 未知 Result。
 */
function classifyLoginResult(text) {
  const r = parseResultResponse(text)
  if (r.result === null) {
    return { ok: false, kind: 'technical', result: null, message: r.message || '登录响应无法解析' }
  }
  if (r.ok) return { ok: true, information: r.information }
  if (r.result === 'InvalidRecaptcha') {
    return { ok: false, kind: 'recaptcha', result: r.result, message: '官网要求 recaptcha 验证（InvalidRecaptcha）' }
  }
  const info = Array.isArray(r.information) ? r.information.join(' ') : r.message
  return { ok: false, kind: 'business', result: r.result, message: `官网登录拒绝（Result=${r.result}）${info ? ': ' + String(info).slice(0, 160) : ''}` }
}

// Home 页是否呈现已登录状态（与 loginFirst 的页面判据一致）
function isLoggedInHome(html) {
  const t = String(html || '')
  return t.includes('ログアウト') || t.includes('マイページ')
}

// ---------- 登录编排（非纯函数：走 client） ----------

// 在既有 client（jar）上执行一次完整登录。成功返回 { ok:true }；
// 失败带 stage（harvest|login|verify|exception）与 kind，绝不抛异常。
async function performLogin(client, userId, password) {
  try {
    await client.req(HOME_PATH) // 先种 session/antiforgery cookie（与浏览器先开 Home 一致）
    const loginRes = await client.req(LOGIN_PAGE_PATH)
    const loginHtml = await loginRes.text()
    const harvest = parseLoginForm(loginHtml)
    if (!loginFormComplete(harvest)) {
      const missing = [
        !harvest.token && 'token',
        !harvest.idField && '账号字段',
        !harvest.passwordField && '密码字段'
      ].filter(Boolean).join('/')
      return { ok: false, stage: 'harvest', kind: 'technical', message: `登录页收割不全（缺 ${missing}），可能是站点改版或未拿到登录页` }
    }
    const body = new URLSearchParams()
    body.set('__RequestVerificationToken', harvest.token)
    body.set(harvest.idField, userId)
    body.set(harvest.passwordField, password)
    body.set('token', 'null') // 站点统一约定：无 recaptcha 时恒为 "null"
    const res = await client.raw(LOGIN_POST_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
    const status = res.status
    const text = await res.text()
    if (status >= 400) {
      return { ok: false, stage: 'login', kind: 'technical', message: `登录 POST HTTP ${status}: ${text.slice(0, 120)}` }
    }
    const verdict = classifyLoginResult(text)
    if (!verdict.ok) {
      return { ok: false, stage: 'login', kind: verdict.kind, message: verdict.message }
    }
    // 自检：GET Home 应出现已登录标志（与 loginFirst 的确认口径一致）
    const homeRes = await client.req(HOME_PATH)
    const homeHtml = await homeRes.text()
    if (!isLoggedInHome(homeHtml)) {
      return { ok: false, stage: 'verify', kind: 'technical', message: '登录 POST 返回 Ok 但 Home 未呈现已登录状态（会话未成立）' }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, stage: 'exception', kind: 'technical', message: e.message }
  }
}

/**
 * 纯 HTTP 登录并建立会话。
 * @param {string} baseUrl - 站点根（adapter._baseUrl，无尾随斜杠亦可）
 * @param {{userId: string, password: string}} creds - 凭据（调用方从 env 读）
 * @param {Function} [fetchImpl] - 测试注入用，默认 global fetch
 * @returns {Promise<{ok:true, session:Object} | {ok:false, stage:string, kind:string, message:string}>}
 *   session = { req, jar, verify(), keepAlive(), close(), closed }
 *   verify(): 查会话是否仍登录（GET Home 判据），返回 boolean。
 *   keepAlive(): 轻量保活——会话活着回 true；掉线时自动重登一次，
 *     重登结果即返回值。供预热停靠期替代浏览器 page.reload 保活。
 */
async function loginViaHttp(baseUrl, creds, fetchImpl) {
  const { userId, password } = creds || {}
  if (!baseUrl) return { ok: false, stage: 'harvest', kind: 'technical', message: 'EDOGAWA_BASE_URL 未配置' }
  if (!userId || !password) return { ok: false, stage: 'harvest', kind: 'technical', message: 'EDOGAWA_USER_ID / EDOGAWA_PASSWORD 未配置' }
  const client = createHttpClient(baseUrl, fetchImpl, { timeoutMs: 10000 })
  const first = await performLogin(client, userId, password)
  if (!first.ok) return first
  console.log('[edogawa] HTTP 登录成功（纯接口会话已建立，Home 已确认 ログアウト）')
  const session = {
    req: client.req,
    jar: client.jar,
    closed: false,
    async verify() {
      try {
        const res = await client.req(HOME_PATH)
        return isLoggedInHome(await res.text())
      } catch {
        return false
      }
    },
    async keepAlive() {
      if (session.closed) return false
      if (await session.verify()) return true
      console.log('[edogawa] HTTP 会话保活：已掉线，尝试重新 HTTP 登录')
      const again = await performLogin(client, userId, password)
      if (again.ok) {
        console.log('[edogawa] HTTP 会话保活：重新登录成功')
        return true
      }
      console.log(`[edogawa] HTTP 会话保活：重新登录失败（${again.stage}: ${again.message}）`)
      return false
    },
    close() {
      session.closed = true
    }
  }
  return { ok: true, session }
}

module.exports = {
  LOGIN_PAGE_PATH,
  LOGIN_POST_PATH,
  HOME_PATH,
  ID_FIELD,
  PASSWORD_FIELD,
  CookieJar,
  createHttpClient,
  parseLoginForm,
  loginFormComplete,
  classifyLoginResult,
  isLoggedInHome,
  performLogin,
  loginViaHttp
}
