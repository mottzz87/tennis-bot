'use strict'

/**
 * 手动扫描（/run）状态消息的收尾登记（PR #53）。
 *
 * telegram-bot 发出「🚀 手动执行监控 / ⏳ 正在抓取最新数据...」后，把
 * { chatId, messageId } 随 POST /api/run 传给 monitor；monitor 为这条状态
 * 消息建一个组：本次 run 涉及的平台全部完成后才收尾——
 *   任一平台有结果 → finalize 删掉状态消息（结果推送已另发）
 *   全部无结果     → finalize 把状态消息原地编辑为「📭 暂无可预约」
 *   无结果且有失败 → finalize 编辑为失败提示
 * 收尾动作（Telegram 编辑/删除）由注入的 finalize 回调执行，本模块只管
 * 记账与"只收尾一次"的语义。failsafeMs 到期强制收尾，防止某个平台的
 * 完成回报丢失时状态消息永远停在"正在抓取"。
 */
function createManualRunStatusRegistry({ finalize, failsafeMs = 30 * 60 * 1000 } = {}) {
  if (typeof finalize !== 'function') throw new Error('finalize 回调必填')
  const groups = new Map() // key -> group

  async function finish(group) {
    if (!group || group.finalized) return
    group.finalized = true
    if (group.timer) {
      clearTimeout(group.timer)
      group.timer = null
    }
    groups.delete(group.key)
    try {
      await finalize(group)
    } catch {
      // 收尾失败静默：状态消息最多停在"正在抓取"，不影响扫描主流程
    }
  }

  /**
   * 为一条状态消息建组。platformNames = 本次 run 待完成的平台全集；
   * botPlatform = 用哪个平台的 bot 身份收尾（同组平台共用同一 bot）。
   */
  function create(chatId, messageId, botPlatform, platformNames) {
    const key = `${chatId}:${messageId}`
    const group = {
      key,
      chatId,
      messageId,
      botPlatform,
      pending: new Set(platformNames || []),
      anyResults: false,
      anyError: false,
      finalized: false,
      timer: null
    }
    groups.set(key, group)
    if (group.pending.size === 0) {
      // 没有待完成平台：立即收尾（按无结果处理）
      void finish(group)
      return group
    }
    if (failsafeMs > 0) {
      group.timer = setTimeout(() => { void finish(group) }, failsafeMs)
      group.timer.unref?.()
    }
    return group
  }

  /**
   * 回报一个平台的手动 /run 真正执行完毕。
   * outcome: 'results'（有推送结果）| 'empty'（无结果）| 'error'（执行抛错/无法执行）
   * /run 已改为即时推送（2026-12-06 晚）：各平台在推送完后立即回报，
   * 全组回报齐了才收尾状态消息。
   */
  async function complete(group, platformName, outcome) {
    if (!group || group.finalized) return
    if (outcome === 'results') group.anyResults = true
    else if (outcome === 'error') group.anyError = true
    group.pending.delete(platformName)
    if (group.pending.size === 0) await finish(group)
  }

  return { create, complete, groups }
}

module.exports = { createManualRunStatusRegistry }
