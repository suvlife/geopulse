// 交互与无障碍的纯逻辑层：不依赖 DOM / React，便于单测。
// 约定：hooks 旧字段（loading / error / updatedAt / source）保持兼容，
// 架构专家新增的 refreshing / stale / degraded / snapshot 字段按"有则优先"消费。
import { fmtTime } from './geo.js'

// 模块顺序必须与现有 .tab 顺序一致（scripts/*.mjs 依赖第 5 个 tab 为船舶）
export const MODES = [
  { id: 'typhoon', label: '台风', icon: '🌀' },
  { id: 'quake', label: '地震', icon: '🌍' },
  { id: 'flight', label: '航班', icon: '✈️' },
  { id: 'satellite', label: '卫星', icon: '🛰' },
  { id: 'ship', label: '船舶', icon: '🚢' },
]

export const modeIndex = (id) => MODES.findIndex((m) => m.id === id)

// 数据状态：区分"加载中 / 刷新中 / 实时 / 无数据 / 请求失败 / 旧数据 / 降级 / 历史快照"
export const STATUS = Object.freeze({
  LOADING: 'loading',
  REFRESHING: 'refreshing',
  READY: 'ready',
  EMPTY: 'empty',
  ERROR: 'error',
  STALE_ERROR: 'stale-error',
  STALE_DELAY: 'stale-delay',
  DEGRADED: 'degraded',
  SNAPSHOT: 'snapshot',
})

// 多久没更新就算"数据延迟"（各模块轮询周期不同）
export const STALE_MS = {
  typhoon: 15 * 60e3, // 5 分钟轮询
  quake: 5 * 60e3, // 2 分钟轮询
  flight: 3 * 60e3, // 60 秒轮询 + 180 秒边缘缓存
  satellite: 6 * 3600e3, // TLE 快照
  ship: 3 * 60e3, // AIS 流 1.5s 同步
}

const EMPTY_HINTS = {
  typhoon: '当前没有可展示的台风。可稍后刷新，或等待数据源更新。',
  quake: '当前筛选条件下没有地震记录。可放宽最小震级或切换时间范围。',
  flight: '当前视野内暂无航班。可移动或缩小地图到其他区域。',
  satellite: '当前没有可展示的卫星。可清除搜索词或开启更多星座分组。',
  ship: '当前视野内暂无船舶。可移动地图到繁忙航道后再试。',
}

export const emptyHint = (mode) =>
  EMPTY_HINTS[mode] || '当前条件下没有可展示的数据。'

/**
 * 判定模块的数据状态。字段全部可选，缺省时按"无数据"处理。
 * 优先级：失败(无数据) > 加载中 > 降级 > 历史快照 > 失败(有旧数据) > 无数据 > 延迟 > 刷新中 > 实时
 */
export function resolveDataStatus(input = {}) {
  const {
    loading = false,
    refreshing = false,
    connecting = false,
    error = null,
    count = 0,
    updatedAt = null,
    now = Date.now(),
    staleMs = null,
    stale = false,
    degraded = false,
    demo = false,
    snapshot = false,
  } = input || {}

  const n = Number.isFinite(Number(count)) ? Number(count) : 0
  const hasError = !!error

  // 失败且手上没有任何数据：必须说"请求失败"，不能因为正在重试而说成"加载中"
  if (hasError && n === 0) return STATUS.ERROR
  if ((loading || connecting) && n === 0) return STATUS.LOADING
  if (degraded || demo) return STATUS.DEGRADED
  if (snapshot) return STATUS.SNAPSHOT
  if (hasError) return STATUS.STALE_ERROR
  if (n === 0) return STATUS.EMPTY
  if (stale) return STATUS.STALE_DELAY
  if (staleMs != null && Number.isFinite(updatedAt) && now - updatedAt > staleMs) {
    return STATUS.STALE_DELAY
  }
  if (loading || refreshing) return STATUS.REFRESHING
  return STATUS.READY
}

const TONES = {
  [STATUS.READY]: 'live',
  [STATUS.REFRESHING]: 'live',
  [STATUS.LOADING]: 'muted',
  [STATUS.EMPTY]: 'muted',
  [STATUS.ERROR]: 'error',
  [STATUS.STALE_ERROR]: 'warn',
  [STATUS.STALE_DELAY]: 'warn',
  [STATUS.DEGRADED]: 'warn',
  [STATUS.SNAPSHOT]: 'warn',
}

// 复用现有 .badge / .badge.live / .badge.demo，附加 gp- 语义 class 供视觉专家细化
const BADGE_CLASS = {
  live: 'badge live',
  warn: 'badge demo gp-badge-warn',
  error: 'badge demo gp-badge-error',
  muted: 'badge gp-badge-muted',
}

const timeText = (t) => (Number.isFinite(t) ? fmtTime(t) : null)

/**
 * 状态 → 中文 microcopy。
 * 返回 { code, tone, badgeClass, badge, headline, detail, alert }
 * 铁律：除 ready/refreshing 外，绝不出现"实时"字样。
 */
export function statusCopy(status, ctx = {}) {
  const { error = null, updatedAt = null, now = Date.now(), module: mod = null, detail: detailOverride = null } = ctx || {}
  const code = TONES[status] ? status : 'unknown'
  const tone = TONES[code] || 'muted'
  const when = timeText(updatedAt)
  const errText = error ? `：${error}` : ''

  let badge = '状态未知'
  let headline = '数据状态未知'
  let detail = '请稍后重试或刷新页面。'
  let alert = false

  switch (code) {
    case STATUS.READY:
      badge = '实时数据'
      headline = when ? `更新于 ${when}` : '数据已就绪'
      detail = ''
      break
    case STATUS.REFRESHING:
      badge = '实时数据'
      headline = when ? `更新于 ${when} · 正在刷新…` : '正在刷新…'
      detail = ''
      break
    case STATUS.LOADING:
      badge = '加载中'
      headline = '正在加载数据…'
      detail = '首次加载可能需要数秒；若长时间无响应，可点击右上角刷新重试。'
      break
    case STATUS.EMPTY:
      badge = '暂无数据'
      headline = '暂无数据'
      detail = emptyHint(mod)
      break
    case STATUS.ERROR:
      badge = '加载失败'
      headline = `请求失败${errText}`
      detail = '尚未获取到任何数据。可点击"重试"，系统也会自动重试。'
      alert = true
      break
    case STATUS.STALE_ERROR:
      badge = '数据未更新'
      headline = `刷新失败${errText}`
      detail = `当前显示的是${when ? ` ${when} 的` : ''}旧数据，不是实时数据。`
      alert = true
      break
    case STATUS.STALE_DELAY:
      badge = '数据延迟'
      headline = `数据延迟：已 ${fmtAgeZh(now - updatedAt)}未更新`
      detail = `当前显示的是${when ? ` ${when} 的` : ''}数据，可能不是最新状态。`
      break
    case STATUS.DEGRADED:
      badge = '演示数据'
      headline = '当前为演示数据（非实时）'
      detail = `数据源不可用${errText}，已切换为演示数据；系统会自动重连。`
      break
    case STATUS.SNAPSHOT:
      badge = '历史快照'
      headline = '历史快照（非实时）'
      detail = detailOverride || '当前展示的是历史记录，不是实时数据。'
      break
    default:
      break
  }

  // 允许调用方覆盖说明文案（如卫星 TLE 纪元时效），但绝不覆盖"不是实时"的事实
  const finalDetail = detailOverride || detail
  return { code, tone, badgeClass: BADGE_CLASS[tone], badge, headline, detail: finalDetail, alert }
}

// 只有"值得打断用户"的状态变化才播报，避免每次轮询都刷屏
const ANNOUNCE = new Set([
  STATUS.ERROR, STATUS.STALE_ERROR, STATUS.STALE_DELAY,
  STATUS.DEGRADED, STATUS.SNAPSHOT, STATUS.EMPTY,
])

export function shouldAnnounce(prev, next) {
  if (!next || next === prev) return false
  if (next === STATUS.REFRESHING || next === STATUS.LOADING) return false
  if (next === STATUS.READY) return true
  return ANNOUNCE.has(next)
}

export function fmtAgeZh(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知时长'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时`
  return `${Math.floor(h / 24)} 天`
}

const num = (v, digits = 1) => (Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : null)

/** 选中某条数据时给读屏用户的一句中文播报；字段缺失时降级为通用文案 */
export function describeSelection(mode, item) {
  if (!item) return ''
  const parts = []
  switch (mode) {
    case 'quake': {
      const mag = num(item.mag)
      if (mag) parts.push(`M${mag}`)
      if (item.place) parts.push(String(item.place))
      const depth = Number.isFinite(Number(item.depth)) ? Math.round(Number(item.depth)) : null
      if (depth != null) parts.push(`深度 ${depth} 公里`)
      return `已选中地震${parts.length ? ` ${parts.join(' · ')}` : ''}`
    }
    case 'flight': {
      if (item.callsign) parts.push(String(item.callsign))
      if (item.type) parts.push(String(item.type))
      return `已选中航班${parts.length ? ` ${parts.join(' · ')}` : ''}`
    }
    case 'satellite': {
      if (item.name) parts.push(String(item.name))
      if (item.norad != null) parts.push(`NORAD ${item.norad}`)
      return `已选中卫星${parts.length ? ` ${parts.join(' · ')}` : ''}`
    }
    case 'ship': {
      if (item.name) parts.push(String(item.name))
      if (item.mmsi != null) parts.push(`MMSI ${item.mmsi}`)
      return `已选中船舶${parts.length ? ` ${parts.join(' · ')}` : ''}`
    }
    case 'typhoon': {
      if (item.name) parts.push(String(item.name))
      return `已选中台风${parts.length ? ` ${parts.join(' · ')}` : ''}`
    }
    default:
      return '已选中一条数据'
  }
}

/** tablist 的方向键索引计算；返回 -1 表示"不接管该按键"（Tab / Enter / Escape 等保持原生行为） */
export function rovingIndex(current, key, count) {
  if (!Number.isFinite(count) || count <= 0) return -1
  const i = Number.isFinite(current) ? current : 0
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (i + 1) % count
    case 'ArrowLeft':
    case 'ArrowUp':
      return (i - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return -1
  }
}

export function cycleValue(list, current) {
  if (!Array.isArray(list) || !list.length) return current
  const i = list.indexOf(current)
  return list[(i + 1) % list.length]
}

export function panelToggleCopy(open, title = '数据') {
  return {
    text: open ? '收起' : '展开',
    label: `${open ? '收起' : '展开'}${title}面板`,
    expanded: !!open,
  }
}

export function prefersReducedMotion(win) {
  try {
    return !!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function flyDuration(ms, reduced) {
  return reduced ? 0 : ms
}

export function shouldAnimatePulse(reduced, animPaused) {
  return !reduced && !animPaused
}

/** 列表计数文案：总数 / 筛选数 / 截断提示（列表只渲染前 N 条，必须如实告知） */
export function resultCountCopy({ shown = 0, total = 0, query = '', unit = '条', limit = 0 } = {}) {
  const parts = [query ? `筛选出 ${shown} ${unit}` : `共 ${total} ${unit}`]
  if (limit && shown > limit) parts.push(`仅显示前 ${limit} ${unit}`)
  return parts.join('，')
}
