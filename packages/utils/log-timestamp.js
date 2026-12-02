/**
 * 进程级日志时间戳（PR #30，用户要求：每个时间节点的日志要完整、带时间戳，
 * 方便日后回溯对照、持续优化）。
 *
 * 背景：pm2 的文件日志（~/.pm2/logs/*.log）本身不带时间戳——时间戳只有
 * `pm2 logs` 展示时才临时加上，历次复盘都要靠推断对齐时间。这里在进程内
 * 包装 console.log/error/warn，每行行首加 `[MM.DD HH:mm:ss]`（PR #31 瘦身：
 * 点分隔的月.日 + 时:分:秒，全系统 JST 语境、文件日志按日回溯足够，不再带
 * 年份与 JST 字样），文件日志里也带。前缀是纯增量：原有业务标签
 * （[edogawa]/[放号抢] 等）保留在时间戳之后，grep 旧日志的习惯不受影响。
 *
 * 用法：三个服务入口（monitor/booking/telegram-bot）的第一行可执行语句调用
 * installLogTimestamps()，越早越好（在 loadEnv 等其它 require 之前）。
 * 多行消息只前缀首行。monitor 自带的 setupConsoleLogging（ring buffer +
 * runtime 文件）装在本包装之后：它保存的 console._log 正是本包装，输出到
 * stdout/pm2 的行会带 JST 前缀，它自己的 buffer 格式不变。
 */
const util = require('util')

// JST 墙上时间戳：MM.DD HH:mm:ss（与 utils.jstParts 同口径：+9h 后取 UTC 值；
// jstParts 没有秒，这里单独算）
function formatJstTimestamp(now = Date.now()) {
  const d = new Date(now + 9 * 3600 * 1000)
  const p = n => String(n).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}.${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

// 给一段已格式化文本加前缀（只动首行，多行消息的其余行原样）
function prefixLogText(text, now = Date.now()) {
  return `[${formatJstTimestamp(now)}] ${text}`
}

// 里程碑短耗时（PR #31）：<60s 一位小数秒（2.9s），≥60s 用 XmSSs（2m38s）
function formatDurationShort(ms) {
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

function installLogTimestamps() {
  if (console._jstPrefixInstalled) return false
  console._jstPrefixInstalled = true
  for (const level of ['log', 'error', 'warn']) {
    const orig = console[level]
    if (typeof orig !== 'function') continue
    console[level] = (...args) => {
      orig(prefixLogText(util.format(...args)))
    }
  }
  return true
}

// 模式切换跟踪：状态（布尔）变化时 update 返回 true，否则 false。
// 放号日的模式进出里程碑用它去重——只在切换那一刻打一行，不每轮刷屏。
function createTransitionTracker(initial = false) {
  let prev = !!initial
  return {
    update(on) {
      const next = !!on
      const changed = next !== prev
      prev = next
      return changed
    },
    get on() { return prev }
  }
}

module.exports = { formatJstTimestamp, prefixLogText, installLogTimestamps, createTransitionTracker, formatDurationShort }
