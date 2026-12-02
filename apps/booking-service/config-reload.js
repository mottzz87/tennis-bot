// 配置热重拉（booking-service 用）
//
// 背景：booking 跨服部署时只在启动时从 monitor 拉一次配置（index.js 的 loadConfig），
// monitor 侧改了配置（POST /api/config/set）后 booking 不重启就永远拿着旧值。
// 2026-12-02 Variant C 模拟实测：monitor 把 OPEN_AT 平移到 16:20，booking 仍按本地
// 旧值 12:00 算放号截止，第一发 69ms 被拒。本模块提供可重入的 reload：
//   - 跨服模式：重新 fetch monitor 的配置并 loadFromData 生效；
//   - 拉取失败 / 返回无效数据：绝不触碰现有 config，如实返回 { success:false, message }；
//   - 本地模式（无 MONITOR_HOST）：重读本地文件。
// 结果带 configHash（对 {global, platforms} 做键序无关的 sha256），调用方/运维可与
// monitor /api/status 的 config 算同一哈希比对，确认两边配置真的一致。
const crypto = require('crypto')

// 键序无关的稳定序列化（对象键递归排序），保证同一份配置算出同一哈希
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined'
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const keys = Object.keys(v).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`
}

function configHash(config) {
  const payload = stableStringify({ global: config.global || {}, platforms: config.getAllPlatforms() })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

// fetchConfig: () => Promise<parsed.config>（即 monitor /api/status 的 config 字段，
// 形状 { global, platforms }），由 index.js 注入（fetchConfigFromMonitor）。
function createConfigReloader({ monitorHost, config, fetchConfig }) {
  async function reload() {
    if (!monitorHost) {
      config.load()
      return { success: true, source: 'local', platforms: Object.keys(config.getAllPlatforms()), configHash: configHash(config) }
    }
    let data
    try {
      data = await fetchConfig()
    } catch (e) {
      return { success: false, source: 'monitor', message: e.message }
    }
    // monitor 没返回有效配置时绝不能 loadFromData：它会把 global/platforms 清空
    if (!data || typeof data !== 'object' || !data.platforms || typeof data.platforms !== 'object') {
      return { success: false, source: 'monitor', message: 'Monitor 未返回有效配置' }
    }
    config.loadFromData(data)
    return { success: true, source: 'monitor', platforms: Object.keys(config.getAllPlatforms()), configHash: configHash(config) }
  }
  return { reload }
}

module.exports = { createConfigReloader, configHash, stableStringify }
