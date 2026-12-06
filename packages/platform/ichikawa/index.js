/**
 * Ichikawa 平台适配器
 *
 * 负责：
 * - 登录预约网站
 * - 获取空位
 * - 执行预约
 *
 * 扫描与预约均优先走纯 HTTP（http-scan.js / http-book.js），技术失败回退浏览器。
 * 浏览器方法自行管理浏览器生命周期。
 * 取消预约（cancelReservation）只有纯 HTTP 实现（cancel.js），无浏览器回退。
 */
const { chromium } = require('playwright')
const { createTrace, normalizeTimeRange, formatDateDisplayFromIso, setHumanPauseRange, captureFailureEvidence } = require('@tennis-bot/utils')
const { parsePage } = require('./parser')
const { fetchRawSlotsHttp } = require('./http-scan')
const { bookViaHttp } = require('./http-book')
const { cancelReservationViaHttp } = require('./cancel')
const { clickSlot } = require('./booking')
const {
  navigateToSports,
  selectPlaces,
  selectDuration,
  autoSelectWeekdays,
  handleLoginIfNeeded,
  clickApply,
  clickForward,
  getSkipCourtContains
} = require('./login')

const PLATFORM_NAME = 'ichikawa'

function create() {
  const baseUrl = process.env.ICHIKAWA_BASE_URL
  if (!baseUrl) {
    throw new Error('[ichikawa] ICHIKAWA_BASE_URL 未设置，请在 .env 中配置目标网站地址')
  }
  return new IchikawaAdapter(baseUrl)
}

class IchikawaAdapter {
  constructor(baseUrl) {
    this._baseUrl = baseUrl
  }
  get name() {
    return PLATFORM_NAME
  }

  /**
   * 扫描空位：优先纯 HTTP（http-scan），技术失败回退浏览器实现。
   * 两条路径返回同形状的 raw 记录，在此处统一标准化。
   * @param {Object} platformConfig - 平台配置
   * @returns {Promise<Object[]>} Slot 数组
   */
  async fetchSlots(platformConfig) {
    let rawData = null
    if (platformConfig.HTTP_SCAN !== false) {
      try {
        rawData = await fetchRawSlotsHttp(this._baseUrl, platformConfig)
      } catch (e) {
        console.log(`[ichikawa] HTTP 扫描失败，回退浏览器扫描: ${e.message}`)
      }
    }
    if (!rawData) {
      rawData = await this._fetchRawSlotsViaBrowser(platformConfig)
    }

    // 标准化
    const slots = rawData.map(d => {
      const date = d.date
      const time = normalizeTimeRange(d.time)
      const dateDisplay = d.dateDisplay || formatDateDisplayFromIso(date)
      const startHour = time.split('-')[0]
      const endHour = time.split('-')[1]
      return {
        platform: PLATFORM_NAME,
        place: d.place,
        court: d.court,
        date,
        start: `${startHour}:00`,
        end: `${endHour}:00`,
        duration: (Number(endHour) - Number(startHour)) * 60,
        available: true,
        _raw: d
      }
    })

    // 不在 adapter 层记日志：monitor 已按周期汇总「N 空位 无变化/DIFF」，避免重复刷屏
    return slots
  }

  /**
   * 浏览器版扫描（原实现），返回 parsePage 的 raw 记录
   */
  async _fetchRawSlotsViaBrowser(platformConfig) {
    const trace = createTrace()
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox']
    })

    try {
      const page = await browser.newPage()

      // 导航到スポーツ施設选择
      await navigateToSports(page, this._baseUrl)

      // 选择场地
      const places = platformConfig.TARGET_PLACE || []
      await selectPlaces(page, places, platformConfig.STEP_DELAY || 500)

      // 选择表示期间
      const durationText = this._getDurationText(platformConfig)
      await selectDuration(page, durationText, platformConfig.STEP_DELAY || 500)

      // 自动选择星期
      await autoSelectWeekdays(page, platformConfig)

      // 下一步
      await clickForward(page)

      // 解析数据
      const skipCourtContains = getSkipCourtContains(platformConfig)
      return await parsePage(page, skipCourtContains)

    } finally {
      await browser.close()
    }
  }

  /**
   * 执行预约：优先纯 HTTP（http-book），技术失败回退浏览器实现。
   * @param {Object} slotData - 包含 _raw 原始数据的 slot 信息
   * @param {Object} platformConfig - 平台配置
   * @returns {Promise<{success: boolean, message: string}>}
   */
  async book(slotData, platformConfig) {
    setHumanPauseRange(platformConfig.HUMAN_DELAY_MIN, platformConfig.HUMAN_DELAY_MAX, platformConfig.HUMAN_INPUT_EXTRA_MS)
    if (platformConfig.HTTP_BOOK !== false) {
      try {
        return await bookViaHttp(this._baseUrl, platformConfig, slotData)
      } catch (e) {
        console.log(`[ichikawa] HTTP 预约失败，回退浏览器预约: ${e.message}`)
      }
    }
    return this._bookViaBrowser(slotData, platformConfig)
  }

  /**
   * 浏览器版预约（原实现）
   */
  async _bookViaBrowser(slotData, platformConfig) {
    const trace = createTrace()
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox']
    })
    const label = `ichikawa-${slotData.place}-${slotData.date}-${slotData.start || ''}`
    let page = null

    try {
      page = await browser.newPage()

      // 导航
      await navigateToSports(page, this._baseUrl)

      // 选择场地
      await selectPlaces(page, [slotData.place], platformConfig.STEP_DELAY || 500)

      // 选择表示期间
      const durationText = this._getDurationText(platformConfig)
      await selectDuration(page, durationText, platformConfig.STEP_DELAY || 500)

      // 自动选择星期
      await autoSelectWeekdays(page, platformConfig)

      // 下一步
      await clickForward(page)

      // 点击目标 slot
      const raw = slotData._raw || slotData
      await clickSlot(page, raw)

      // 提交
      await clickForward(page)

      await handleLoginIfNeeded(page)
      const applyResult = await clickApply(page)
      if (!applyResult.ok) {
        console.log(`[ichikawa] 预约未成功: ${applyResult.message}`)
        await captureFailureEvidence(page, label)
        return { success: false, message: applyResult.message }
      }

      console.log(`[ichikawa] 预约成功: ${slotData.place} ${slotData.date} ${slotData.start}`)
      return { success: true, message: '' }

    } catch (e) {
      await captureFailureEvidence(page, label)
      console.log(`[ichikawa] 预约失败:`, e.message)
      return { success: false, message: e.message }
    } finally {
      await browser.close()
    }
  }

  /**
   * 取消一条官网预约（纯 HTTP，按次登录；与江户川 cancelReservation
   * 同接口同红线：成功必须回读列表验证消失，见 ./cancel.js 文件头）。
   * 取消没有浏览器回退——用户明确新功能只走 API，失败如实返回。
   * @param {Object} record - bot 预约记录 { place, court, date, time, ... }
   * @returns {Promise<{success:boolean, kind?:string, message:string, alreadyGone?:boolean}>}
   */
  async cancelReservation(record) {
    return cancelReservationViaHttp(this._baseUrl, record)
  }

  _getDurationText(config) {
    const map = config.BOOK_DURATION_MAP
    const dur = config.BOOK_DURATION
    return map?.[dur] || '1ヶ月'
  }
}

module.exports = { create }
