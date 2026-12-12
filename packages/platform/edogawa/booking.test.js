// 放号抢场改造单测（2026-12-12 复盘）：node --test packages/platform/edogawa/booking.test.js
// 覆盖：取消浏览器回退、未开放原地重试、提交超时核实、预约列表解析、HTTP 超时。
const test = require('node:test')
const assert = require('node:assert')
const {
  bookSlot, bookSlotViaApi, bookOneBatch,
  isNotYetOpenMessage, technicalMessage, isAmbiguousSubmit,
  parseReservationListHtml, matchReservationEntry, submitWithVerification
} = require('./booking')
const { createHttpClient } = require('./http-login')

const slot = {
  place: '谷河内テニスコート', court: 'Ａ面', courts: '2A',
  date: '2027-01-17', start: '19:00', end: '21:00', time: '19:00-21:00',
  uid: 'u1', ucode: 'c1'
}
const adapter = { _baseUrl: 'https://example.invalid' }

// 当前 JST 时刻 +1 分钟的 HH:MM，作为 OPEN_AT（保证在未开放重试窗口内）
function openAtSoon() {
  const jst = new Date(Date.now() + 9 * 3600 * 1000 + 60000)
  return `${String(jst.getUTCHours()).padStart(2, '0')}:${String(jst.getUTCMinutes()).padStart(2, '0')}`
}

test('isNotYetOpenMessage / technicalMessage / isAmbiguousSubmit', () => {
  assert.ok(isNotYetOpenMessage('SelectTime/Next 未通过（Result=Error）: E-203-000032'))
  assert.ok(isNotYetOpenMessage('予約申込期間外のため、申込できません。'))
  assert.ok(!isNotYetOpenMessage('未找到匹配的空闲时段'))
  assert.match(technicalMessage('单日查询无结果'), /timeout/)
  assert.strictEqual(technicalMessage('请求超时 timeout（10000ms）'), '请求超时 timeout（10000ms）')
  assert.ok(isAmbiguousSubmit({ ok: false, kind: 'technical', stage: 'exception', message: 'Timeout 30000ms exceeded' }))
  assert.ok(!isAmbiguousSubmit({ ok: false, kind: 'business', stage: 'next', message: 'timeout' }))
  assert.ok(!isAmbiguousSubmit({ ok: false, kind: 'technical', stage: 'harvest', message: '字段不全' }))
})

test('bookSlot 技术失败直接返回，绝不走浏览器', async () => {
  process.env.EDOGAWA_USER_ID = 'x'
  process.env.EDOGAWA_PASSWORD = 'y'
  const r = await bookSlot(adapter, slot, {}, {
    bookSlotViaApi: async () => ({ outcome: 'technical', reason: '导航异常: boom' }),
    bookSlotViaBrowser: async () => { throw new Error('不应被调用') }
  })
  assert.strictEqual(r.success, false)
  assert.strictEqual(r.kind, 'technical')
  assert.match(r.message, /timeout/)
})

test('bookSlotViaApi 未开放（E-203）原地重试到成功', async () => {
  let hops = 0
  const r = await bookSlotViaApi(adapter, slot,
    { RELEASE_GRAB: true, RELEASE_REMINDER: { OPEN_AT: openAtSoon() } }, 50, 2, {
      retryDelayMs: 1,
      createHttpClient: () => ({ req: async () => ({}) }),
      performLogin: async () => ({ ok: true }),
      resolveDailyTimeUrl: async (req, s, d, o, opts) => {
        assert.strictEqual(opts.singleDayOnly, true)
        return { ok: true, timeUrl: '/user/AvailabilityCheckApplySelectTime', fellBack: false }
      },
      postTimeNext: async () => {
        hops++
        if (hops === 1) return { ok: false, stage: 'next', message: 'SelectTime/Next 未通过（Result=Error）: E-203-000032' }
        return { ok: true, html: '<html></html>', meta: { selectedCells: [{ from: 1900, to: 2100 }] } }
      },
      submitViaApi: async () => ({ ok: true, completeUrl: '/user/AvailabilityCheckApplyComplete' })
    })
  assert.strictEqual(hops, 2)
  assert.strictEqual(r.outcome, 'final')
  assert.strictEqual(r.result.success, true)
})

test('bookSlotViaApi 选不到格 = 业务终态（已被抢走）', async () => {
  const r = await bookSlotViaApi(adapter, slot, { RELEASE_GRAB: true }, 50, 2, {
    createHttpClient: () => ({ req: async () => ({}) }),
    performLogin: async () => ({ ok: true }),
    resolveDailyTimeUrl: async () => ({ ok: true, timeUrl: '/t', fellBack: false }),
    postTimeNext: async () => ({ ok: false, stage: 'select', message: '未找到匹配的空闲时段' })
  })
  assert.strictEqual(r.result.success, false)
  assert.strictEqual(r.result.kind, 'business')
})

test('submitWithVerification 提交超时但官网列表已订上 → 成功', async () => {
  const api = await submitWithVerification({
    req: async () => ({}), slot, platformConfig: {}, html: '<html></html>',
    deps: {
      submitViaApi: async () => ({ ok: false, kind: 'technical', stage: 'exception', message: 'apiRequestContext.post: Timeout 30000ms exceeded' }),
      verifyBooked: async () => ({ facility: '谷河内テニスコート Ａ面', date: slot.date, time: slot.time })
    }
  })
  assert.strictEqual(api.ok, true)
  assert.strictEqual(api.verified, true)
})

test('submitWithVerification 提交超时且列表未见 → 技术失败 noRetry 带技术词', async () => {
  const api = await submitWithVerification({
    req: async () => ({}), slot, platformConfig: {}, html: '<html></html>',
    deps: {
      submitViaApi: async () => ({ ok: false, kind: 'technical', stage: 'exception', message: 'socket hang up' }),
      verifyBooked: async () => null
    }
  })
  assert.strictEqual(api.ok, false)
  assert.strictEqual(api.kind, 'technical')
  assert.strictEqual(api.noRetry, true)
  assert.match(api.message, /timeout|socket hang up/)
})

test('submitWithVerification 演练绝不核实不提交', async () => {
  let verified = false
  const api = await submitWithVerification({
    req: async () => ({}), slot, platformConfig: {}, dryRun: true, html: '<html></html>',
    deps: {
      submitViaApi: async ({ dryRun }) => ({ ok: false, kind: 'dry-run', dryRun, stage: 'dry-run', message: '演练：Validate 通过，未提交' }),
      verifyBooked: async () => { verified = true; return null }
    }
  })
  assert.strictEqual(api.kind, 'dry-run')
  assert.strictEqual(verified, false)
})

test('parseReservationListHtml + matchReservationEntry', () => {
  const html = `
    <dl><dt>施設</dt><dd>本予約 谷河内テニスコート Ａ面</dd></dl>
    <dl><dt>利用日</dt><dd>2027/1/17 (日)</dd></dl>
    <dl><dt>時間帯</dt><dd>19:00 ～ 21:00</dd></dl>
    <dl><dt>施設</dt><dd>本予約 水辺のスポーツガーデン 水辺テニスＤ面</dd></dl>
    <dl><dt>利用日</dt><dd>2027/1/10 (日)</dd></dl>
    <dl><dt>時間帯</dt><dd>20:00 ～ 22:00</dd></dl>`
  const entries = parseReservationListHtml(html)
  assert.strictEqual(entries.length, 2)
  assert.ok(matchReservationEntry(entries, slot))
  assert.strictEqual(matchReservationEntry(entries, { ...slot, court: 'Ｂ面' }), null)
  assert.strictEqual(matchReservationEntry(entries, { ...slot, time: '18:00-21:00' }), null)
})

test('bookOneBatch 纯 API：选不到格业务终态，技术失败带 timeout', async () => {
  const deadline = Date.now() + 60000
  const openMs = Date.now() - 60000
  const biz = await bookOneBatch(null, async () => ({}), adapter, [slot], {}, deadline, openMs, {
    deps: {
      getBatchTimePageUrl: async () => 'https://example.invalid/t',
      postTimeNext: async () => ({ ok: false, stage: 'select', message: '未找到匹配的空闲时段' })
    }
  })
  assert.strictEqual(biz.kind, 'business')
  const tech = await bookOneBatch(null, async () => ({}), adapter, [slot], {}, deadline, openMs, {
    deps: {
      getBatchTimePageUrl: async () => { throw new Error('单日查询无结果（不走整期回退） (timeout)') }
    }
  })
  assert.strictEqual(tech.kind, 'technical')
  assert.match(tech.message, /timeout/)
  assert.ok(!tech.message.includes('可能已被预约'))
})

test('bookOneBatch 未开放原地重试', async () => {
  let hops = 0
  const r = await bookOneBatch(null, async () => ({}), adapter, [slot], {},
    Date.now() + 60000, Date.now() + 60000, {
      deps: {
        retryDelayMs: 1,
        getBatchTimePageUrl: async () => 'https://example.invalid/t',
        postTimeNext: async () => {
          hops++
          if (hops === 1) return { ok: false, stage: 'next', message: 'E-203-000032 申込期間外' }
          return { ok: true, html: '<html></html>' }
        },
        submitViaApi: async () => ({ ok: true, completeUrl: null })
      }
    })
  assert.strictEqual(hops, 2)
  assert.strictEqual(r.success, true)
})

test('createHttpClient 超时错误文案带 timeout 且传 AbortSignal', async () => {
  let seenSignal = null
  const client = createHttpClient('https://example.invalid', async (url, opts) => {
    seenSignal = opts.signal
    const e = new Error('The operation timed out')
    e.name = 'TimeoutError'
    throw e
  }, { timeoutMs: 10000 })
  await assert.rejects(() => client.req('/user/Home'), /timeout/)
  assert.ok(seenSignal instanceof AbortSignal)
})
