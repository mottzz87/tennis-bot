// 替补逻辑单元测试（2026-12-11）：node --test apps/monitor-service/release-targets.test.js
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  ReleaseTargetStore, sortDesignatedTargets, nextGrabWave, countGrabSuccess,
  RESULT_SKIPPED_CAP
} = require('./release-targets')

const slot = (date, court, time, priority) => ({
  platform: 'edogawa', place: '谷河内テニスコート', court, date, time,
  start: time.slice(0, 5), end: time.slice(6), dateDisplay: date,
  uid: `${date}_${court}_${time}`, ucode: `${date}_${court}_${time}`,
  ...(priority != null ? { priority } : {})
})

test('sortDesignatedTargets: 替补排在全部主目标之后，不按日期插入', () => {
  const mains = [slot('2027-01-10', 'Ｄ面', '18:00-21:00'), slot('2027-01-31', 'HI面', '12:00-14:00')]
  const subs = [slot('2027-01-10', '水辺Ｄ面', '20:00-22:00', 1), slot('2027-01-11', 'EGE面', '13:00-16:00', 1)]
  const sorted = sortDesignatedTargets([...subs, ...mains])
  assert.deepStrictEqual(sorted.map(s => s.court), ['Ｄ面', 'HI面', '水辺Ｄ面', 'EGE面'])
})

test('nextGrabWave: 无上限一波全取（旧行为）', () => {
  const targets = [1, 2, 3]
  assert.deepStrictEqual(nextGrabWave(targets, [null, null, null], null), [0, 1, 2])
  assert.deepStrictEqual(nextGrabWave(targets, [{ success: true }, null, null], 0), [1, 2])
})

test('nextGrabWave: 有上限按还差个数分波，抢满返回空', () => {
  const targets = Array.from({ length: 13 }, (_, i) => i)
  const results = new Array(13).fill(null)
  assert.deepStrictEqual(nextGrabWave(targets, results, 6), [0, 1, 2, 3, 4, 5])
  // 主目标 4 成 2 被抢 → 下一波只取 2 个替补
  for (let i = 0; i < 4; i++) results[i] = { success: true }
  results[4] = { success: false, message: '已被预约' }
  results[5] = { success: false, message: '已被预约' }
  assert.deepStrictEqual(nextGrabWave(targets, results, 6), [6, 7])
  results[6] = { success: true }
  results[7] = { success: false, message: '已被预约' }
  assert.deepStrictEqual(nextGrabWave(targets, results, 6), [8])
  results[8] = { success: true }
  assert.strictEqual(countGrabSuccess(results), 6)
  assert.deepStrictEqual(nextGrabWave(targets, results, 6), [])
})

test('nextGrabWave: dryRun 占名额（演练模拟封顶）', () => {
  const results = [{ success: false, dryRun: true }, { success: false, dryRun: true }, null]
  assert.deepStrictEqual(nextGrabWave([1, 2, 3], results, 2), [])
})

test('nextGrabWave: 演练业务失败不占名额，顺位补替补', () => {
  // 主目标4 cap4：第2个无场地业务失败(dryRun=false,kind=business)
  const targets = [1, 2, 3, 4, 5, 6]
  const results = [
    { success: false, dryRun: true },
    { success: false, dryRun: false, kind: 'business', message: '未找到匹配的空闲时段' },
    { success: false, dryRun: true },
    { success: false, dryRun: true },
    null, null
  ]
  assert.strictEqual(countGrabSuccess(results), 3)
  assert.deepStrictEqual(nextGrabWave(targets, results, 4), [4])
  results[4] = { success: false, dryRun: false, kind: 'business' }
  assert.deepStrictEqual(nextGrabWave(targets, results, 4), [5])
  results[5] = { success: false, dryRun: true }
  assert.strictEqual(countGrabSuccess(results), 4)
  assert.deepStrictEqual(nextGrabWave(targets, results, 4), [])
})

test('store: successCap 落盘、priority 保留、跨月失效、抢满未尝试归档', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'))
  const store = new ReleaseTargetStore({ dir })
  const month = '2027-01'
  store.add(month, slot('2027-01-10', 'Ｄ面', '18:00-21:00'))
  store.add(month, slot('2027-01-10', '水辺Ｄ面', '20:00-22:00', 1))
  assert.strictEqual(store.getSuccessCap(month), null)
  assert.strictEqual(store.setSuccessCap(month, 6), 6)
  // 新实例读回（重启后仍生效）
  const store2 = new ReleaseTargetStore({ dir })
  assert.strictEqual(store2.getSuccessCap(month), 6)
  const list = store2.list(month)
  assert.strictEqual(list[1].priority, 1)
  // 抢满未尝试出名单归档
  const removed = store2.remove(month, list[1].ucode, '开抢结果出名单', RESULT_SKIPPED_CAP)
  assert.strictEqual(removed.result, '抢满未尝试')
  assert.strictEqual(store2.grabProgress(month).processed, 0)
  // 跨月 cap 失效
  assert.strictEqual(store2.getSuccessCap('2027-02'), null)
  // 清除 cap
  store2.setSuccessCap(month, 6)
  assert.strictEqual(store2.setSuccessCap(month, null), null)
  fs.rmSync(dir, { recursive: true, force: true })
})
