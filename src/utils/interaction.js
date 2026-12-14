// 交互与无障碍的纯逻辑层：不依赖 DOM / React，便于单测。
// 约定：hooks 旧字段（loading / error / updatedAt / source）保持兼容，
// 架构专家新增的 refreshing / stale / degraded / snapshot 字段按"有则优先"消费。
import { fmtTime } from './geo.js'
import { COPY, badge } from '../copy.js'
// 降级名单的唯一事实来源在架构侧(tleLoader):UI 不得自行维护一份,
// 否则新增原因码时两边会漂移,出现"loader 说不降级、UI 说降级"或反之。
import { DEGRADING_REASONS as TLE_DEGRADING_REASONS } from '../hooks/tleLoader.js'
// 实时 / 非实时的分界(24h)同样只有一个事实来源:架构侧的 TLE_POLICY。
import { TLE_POLICY, isLiveAge } from '../hooks/tleStats.js'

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
  // 已有旧快照、后台正在尝试获取更新：与 REFRESHING（实时）严格区分
  SNAPSHOT_UPDATING: 'snapshot-updating',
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
  [STATUS.SNAPSHOT_UPDATING]: 'warn',
}

// 复用现有 .badge / .badge.live / .badge.demo，附加 gp- 语义 class 供视觉专家细化
const BADGE_CLASS = {
  live: 'badge live',
  warn: 'badge demo gp-badge-warn',
  error: 'badge demo gp-badge-error',
  muted: 'badge gp-badge-muted',
}

// ── 面板徽标：状态码 → 徽标词（五个面板共用，禁止各面板按自有字段自拼） ──────
// 铁律：只有 ready / refreshing 允许「实时」；未识别的状态码一律按「非实时」兜底。
export const PANEL_WORD = {
  [STATUS.READY]: COPY.quake.badge.live,
  [STATUS.REFRESHING]: COPY.quake.badge.live,
  [STATUS.LOADING]: COPY.quake.badge.loading,
  [STATUS.ERROR]: COPY.quake.badge.failed,
  [STATUS.EMPTY]: COPY.quake.badge.empty,
  [STATUS.STALE_ERROR]: COPY.quake.badge.nonlive,
  [STATUS.STALE_DELAY]: COPY.quake.badge.nonlive,
  [STATUS.DEGRADED]: COPY.quake.badge.nonlive,
  [STATUS.SNAPSHOT]: COPY.quake.badge.nonlive,
  [STATUS.SNAPSHOT_UPDATING]: COPY.quake.badge.nonlive,
}

/** 状态码 → 徽标里的「状态」词；words 可覆盖个别码（如船舶连接中、演示数据）。 */
export function panelWord(status, words = null) {
  return words?.[status?.code] || PANEL_WORD[status?.code] || COPY.quake.badge.nonlive
}

/**
 * 面板徽标 = 来源 · 状态词。徽标色/形状只由状态码派生：
 * live 类只在「实时」时出现；未知码按非实时兜底，绝不继承可疑的旧 badgeClass。
 */
export function panelBadge(status, { source = '', words = null } = {}) {
  const code = status?.code
  const word = panelWord(status, words)
  const isLive = (code === STATUS.READY || code === STATUS.REFRESHING)
    && word === COPY.quake.badge.live
  const codeTone = TONES[code] || 'warn'
  const tone = isLive ? 'live' : codeTone === 'live' ? 'muted' : codeTone
  return {
    ...(status || {}),
    badge: badge(source, word),
    badgeClass: isLive ? BADGE_CLASS.live : BADGE_CLASS[tone] || BADGE_CLASS.warn,
    badgeTone: tone,
  }
}

// 窄屏顶栏的紧凑状态词：同一套状态语义，只是去掉来源并挑更短的说法。
const COMPACT_WORD = {
  typhoon: {
    [STATUS.DEGRADED]: COPY.typhoon.badge.demo,
    [STATUS.SNAPSHOT]: COPY.typhoon.badge.history,
  },
  ship: { [STATUS.DEGRADED]: COPY.ship.badge.demo },
}

export function compactStatusText(status, mode = '') {
  const code = status?.code
  if (!code) return ''
  // 船舶重连中（尚无错误）不能说「实时」；状态码仍是 ready/loading 时改说「连接中…」
  if (mode === 'ship' && status.connecting
    && (code === STATUS.READY || code === STATUS.REFRESHING || code === STATUS.LOADING)) {
    return COPY.ship.badge.connecting
  }
  return COMPACT_WORD[mode]?.[code] || PANEL_WORD[code] || COPY.quake.badge.nonlive
}

const timeText = (t) => (Number.isFinite(t) ? fmtTime(t) : null)
// null/空串不能交给 Number():Number(null)=0 会伪造“0 秒”的年龄/等待
const finiteOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

// ── Worker 响应头契约 → 可读来源说明（A-38）───────────────────────────
// 航班:上游来源 + X-Cache / X-Stale / X-Stale-Age。只在一处(徽标来源)出现,
// 不额外堆叠状态行。
export function flightSourceText(source, { cache = null, stale = false, staleAgeMs = null } = {}) {
  const base = source || COPY.flight.source
  if (stale) {
    const ageMs = finiteOrNull(staleAgeMs)
    const age = ageMs != null ? fmtAgeZh(ageMs) : null
    return `${base} · ${COPY.flight.sourceNote.stale(age)}`
  }
  if (cache === 'HIT') return `${base} · ${COPY.flight.sourceNote.cacheHit}`
  return base
}

// 台风:Worker X-Source 区分主源 / 上一年度回退;X-Cache 命中或 stale 副本同样可见。
export function typhoonOriginText(origin) {
  if (!origin) return null
  const note = COPY.typhoon.originNote
  let text = origin.via === 'direct'
    ? note.direct
    : origin.source === 'fallback' ? note.fallback
      : origin.source === 'primary' ? note.primary
        : note.unknown
  if (origin.stale) {
    const ageMs = finiteOrNull(origin.staleAgeMs)
    const age = ageMs != null ? fmtAgeZh(ageMs) : null
    text += `（${note.stale(age)}）`
  } else if (origin.cache === 'HIT') {
    text += `（${note.cacheHit}）`
  }
  return text
}

// Retry-After → 可读等待时间,避免把裸秒数/英文头名展示给用户。
export function retryAfterText(seconds) {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s <= 0) return null
  const fmt = s < 60 ? `${Math.round(s)} 秒` : s < 3600 ? `${Math.round(s / 60)} 分钟` : `${(s / 3600).toFixed(1)} 小时`
  return fmt
}

/**
 * 状态 → 中文 microcopy。
 * 返回 { code, tone, badgeClass, badge, headline, detail, alert }
 * 铁律：除 ready/refreshing 外，绝不出现"实时"字样。
 */
export function statusCopy(status, ctx = {}) {
  const {
    error = null, updatedAt = null, now = Date.now(), module: mod = null,
    detail: detailOverride = null, retryAfterS = null, noActive = false,
  } = ctx || {}
  const code = TONES[status] ? status : 'unknown'
  const tone = TONES[code] || 'muted'
  const when = timeText(updatedAt)
  const errText = error ? `：${error}` : ''
  // 上游要求等待时给出可读时长;绝不裸露 Retry-After / X-Cache 等英文头名
  const waitText = retryAfterText(retryAfterS)
  const waitNote = waitText ? `上游要求等待约 ${waitText}后再试。` : ''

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
      detail = `尚未获取到任何数据。可点击"重试"，系统也会自动重试。${waitNote}`
      alert = true
      break
    case STATUS.STALE_ERROR:
      badge = '数据未更新'
      headline = `刷新失败${errText}`
      detail = `当前显示的是${when ? ` ${when} 的` : ''}旧数据，不是实时数据。${waitNote}`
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
      detail = `数据源不可用${errText}，已切换为演示数据；系统会自动重连。${waitNote}`
      break
    case STATUS.SNAPSHOT:
      badge = '历史快照'
      if (mod === 'typhoon' && noActive === true) {
        // 仅当当年列表已成功核实（即使为空）却无 is_current=1 时，才可断言“当前无活跃台风”
        headline = '当前无活跃台风 · 已停编回看（非实时）'
        detail = detailOverride || (error
          ? `当前没有活跃台风，以下为最近已停编的台风记录，不是实时数据。刷新失败：${error}。${waitNote}`
          : '当前没有活跃台风，以下为最近已停编的台风记录，不是实时数据。')
      } else {
        headline = '历史快照（非实时）'
        // 历史快照的后台刷新失败不得静默:原因写进 detail,同时保留“非实时”事实
        detail = detailOverride || (error
          ? `当前展示的是历史记录，不是实时数据；刷新失败：${error}。${waitNote}`
          : '当前展示的是历史记录，不是实时数据。')
      }
      break
    case STATUS.SNAPSHOT_UPDATING:
      badge = '历史快照'
      if (mod === 'typhoon' && noActive === true) {
        headline = '当前无活跃台风 · 已停编回看（非实时）· 正在尝试获取更新数据…'
        detail = error
          ? `当前没有活跃台风，以下为最近已停编的台风记录，不是实时数据；正在后台尝试获取更新，上次刷新失败：${error}。${waitNote}`
          : '当前没有活跃台风，以下为最近已停编的台风记录，不是实时数据；正在后台尝试获取更新。'
      } else {
        headline = '历史快照（非实时）· 正在尝试获取更新数据…'
        detail = error
          ? `当前显示的是已有快照，不是实时数据；正在后台尝试获取更新，上次刷新失败：${error}。${waitNote}`
          : '当前显示的是已有快照，不是实时数据；正在后台尝试获取更新。'
      }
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
  STATUS.DEGRADED, STATUS.SNAPSHOT, STATUS.SNAPSHOT_UPDATING, STATUS.EMPTY,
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
// filtered=true 用于非关键词筛选（如地震最小震级）：同时给出筛选数与原始总数。
export function resultCountCopy({ shown = 0, total = 0, query = '', unit = '条', limit = 0, filtered = false } = {}) {
  const parts = [query || filtered ? `筛选出 ${shown} ${unit}` : `共 ${total} ${unit}`]
  if (filtered) parts.push(`共 ${total} ${unit}`)
  if (limit && shown > limit) parts.push(`仅显示前 ${limit} ${unit}`)
  return parts.join('，')
}

// ── 卫星 TLE：稳定原因码 → 用户可读中文 ────────────────────────────────
// 原因码全集来自 src/hooks/tleStats.js、src/hooks/tleLoader.js 与 scripts/tle-snapshot.mjs。
// 架构专家新增原因码时：未收录的码只会进 unknown（不渲染文案），但状态一律按"降级"处理，
// 绝不因为"看不懂"就把可疑数据说成实时。新增码请在这里补一条中文说明。
export const TLE_REASON_COPY = Object.freeze({
  // 纪元 / 时钟
  'clock-skew': '本机时钟与星历纪元相差较大，推算位置可能整体偏移',
  'future-reference': '参考纪元晚于当前时间，至少 1% 的记录位于未来',
  'future-systemic': '上游数据整体晚于当前时间，疑似上游时钟错乱',
  'future-outliers-quarantined': '已隔离纪元严重超前的个别异常记录，不影响整体数据可信度',
  // 快照时效
  'snapshot-stale': '星历快照已超过 24 小时未更新',
  'snapshot-expired': '星历快照已超过 7 天，低轨位置误差可能很大',
  'snapshot-too-old': '星历快照过于陈旧，已判定不可用',
  'empty': '上游没有返回任何星历记录',
  'too-few-records': '星历记录数量异常偏少，已拒绝该来源',
  // 元数据
  'meta-invalid': '星历元数据格式校验未通过，已忽略',
  'meta-mismatch': '星历元数据与实际记录数不符，已忽略',
  'no-meta': '缺少星历元数据，无法交叉核对记录数',
  // 本地快照
  'local-unavailable': '本地星历快照不可用',
  'local-snapshot-stale': '本地星历快照比 Worker 返回的数据旧',
  'tle-unavailable': '本地快照与 Worker 代理均不可用',
  // Worker / 上游（运行期）
  // 来源失败只作为提示性备注:数据是否"非实时"由星历年龄决定,不由来源是否刷新成功决定。
  'worker-unavailable': '后台更新失败：Worker 代理不可用',
  'worker-failed': '后台更新失败：Worker 取数失败',
  'worker-backoff': '上游连续失败，已暂停自动重试，点右上角 ⟳ 可强制刷新',
  'worker-not-needed': '本地快照足够新，无需回源 Worker',
  'worker-older-than-local': 'Worker 返回的数据比本地快照更旧，已保留本地快照',
  'worker-stale-copy': '本次数据来自边缘缓存中的旧副本，不是实时回源（徽标仍以星历年龄为准）',
  'worker-source-snapshot': '本次数据来自站点构建快照（上游不可用时的兜底源）',
  'worker-source-alt': '本次数据来自备用上游',
  'worker-cache-hit': 'Worker 命中边缘缓存',
  'worker-upstream-timeout': '后台更新失败：上游请求超时',
  'worker-upstream-network': '后台更新失败：上游网络错误',
  'worker-upstream-http': '后台更新失败：上游返回 HTTP 错误',
  'worker-upstream-bad-body': '后台更新失败：上游返回的数据无法解析',
  'worker-upstream-dedup': '上游暂无新数据（去重限流），沿用现有快照',
  'refresh-failed': '后台刷新失败，仍在使用旧副本',
  // 上游（构建期 / 通用别名，保持与既有原因码命名兼容）
  'upstream-dedup': '上游对重复请求做了去重限流',
  'upstream-timeout': '上游请求超时',
  'upstream-network-error': '上游网络错误',
  'upstream-http-error': '上游返回 HTTP 错误',
  'upstream-corrupt': '上游返回的数据无法解析',
  'upstream-too-many-future': '上游数据中未来纪元记录过多',
  'upstream-future-systemic': '上游数据整体晚于当前时间',
  'upstream-too-old': '上游数据过于陈旧',
  'http-error': '构建期上游返回 HTTP 错误',
  'network-error': '构建期上游网络错误',
  'too-many-future': '构建期数据中未来纪元记录过多',
  'too-old': '构建期数据过于陈旧',
  'kept-existing': '构建期保留了上一份可用快照',
  'skipped-fresh': '构建期快照仍新鲜，已跳过回源',
  'no-snapshot': '构建期没有可用快照',
})

const asCodeList = (v) => (Array.isArray(v) ? v.filter((c) => typeof c === 'string' && c.trim()) : [])

// 来源类原因码:只作为"提示性来源备注"渲染,绝不触发整模块降级。
// 带上年龄后缀后,用户看到的是"后台更新失败,仍在使用 N 小时前的快照",而不是"数据不可信"。
const SOURCE_ISSUE_CODES = new Set([
  'worker-failed',
  'worker-unavailable',
  'worker-backoff',
  'worker-stale-copy',
  'worker-source-snapshot',
  'worker-source-alt',
  'worker-upstream-timeout',
  'worker-upstream-network',
  'worker-upstream-http',
  'worker-upstream-bad-body',
])

// 「刷新通道本身坏了」的原因码:数据还在实时口径内时只作备注;
// 数据已经非实时(>24h)时,叠加来源失败才升级为降级 —— 旧数据 + 刷不动,确实该提醒。
// (tests/interaction.test.js 锁定:旧快照 + worker-upstream-timeout → 降级且不实时)
const SOURCE_FAILURE_CODES = new Set([
  'worker-failed',
  'worker-unavailable',
  'worker-backoff',
  'worker-stale-copy',
  'worker-upstream-timeout',
  'worker-upstream-network',
  'worker-upstream-http',
  'worker-upstream-bad-body',
])

/**
 * 原因码 → 中文条目。顺序：degradedReasons → sourceNotes → （隔离记录）→ 后台刷新失败。
 * 未知码只进 unknown，不产生文案（"有则用、无则忽略"）。
 * 返回 { items: [{ code, text }], unknown: [code], lines: [text] }
 */
export function describeTleReasons(input = {}) {
  const i = input || {}
  const droppedRaw = i.dropped
  const droppedCount = Array.isArray(droppedRaw)
    ? droppedRaw.length
    : Number.isFinite(Number(droppedRaw)) && Number(droppedRaw) > 0 ? Number(droppedRaw) : 0
  const quarantineNote = droppedCount ? `（已隔离 ${droppedCount} 条）` : ''
  // 可选的星历年龄:给来源类备注补一句"仍在使用 N 小时前的快照"
  const ageMs = finiteOrNull(i.age ?? i.tleAge)
  const ageSuffix = ageMs != null && ageMs >= 0 ? `（仍在使用 ${fmtAgeZh(ageMs)}前的快照）` : ''
  // X-Stale-Age:边缘缓存里那份副本已经存放了多久(与星历本身年龄不同)
  const staleAgeMs = finiteOrNull(i.workerStaleAgeMs ?? i.staleAgeMs)

  const items = []
  const unknown = []
  const seen = new Set()
  const push = (code) => {
    if (typeof code !== 'string' || !code || seen.has(code)) return
    seen.add(code)
    const base = TLE_REASON_COPY[code]
    if (!base) { unknown.push(code); return }
    const suffix = code === 'future-outliers-quarantined' && quarantineNote
      ? quarantineNote
      : code === 'worker-stale-copy' && staleAgeMs != null
        ? `（该边缘副本已存放 ${fmtAgeZh(staleAgeMs)}）`
        : SOURCE_ISSUE_CODES.has(code) ? ageSuffix : ''
    items.push({
      code,
      text: suffix ? `${base}${suffix}` : base,
    })
  }

  for (const code of asCodeList(i.reasons ?? i.tleDegradedReasons)) push(code)
  for (const code of asCodeList(i.notes ?? i.tleSourceNotes)) push(code)
  if (droppedCount && !seen.has('future-outliers-quarantined')) push('future-outliers-quarantined')

  // Retry-After:Worker / 上游明确要求的等待时间,进入可读原因列表(不裸露英文头名)。
  const retryWait = retryAfterText(i.retryAfterS ?? i.tleRetryAfterS)
  if (retryWait) {
    items.push({
      code: 'worker-retry-after',
      text: `上游要求限流等待：建议等待约 ${retryWait}后再重试；也可点右上角 ⟳ 强制刷新`,
    })
  }

  const err = i.refreshError ?? i.tleRefreshError
  if (err) {
    // 已知稳定原因码在详情里翻译成中文且只出现一次；未知原文（如 HTTP 502）保留一次便于排障
    const known = TLE_REASON_COPY[err]
    const hit = items.find((it) => it.code === 'refresh-failed')
    if (hit) { if (!known) hit.text = `${hit.text}（${String(err)}）` }
    else if (known) {
      if (!items.some((it) => it.code === err)) items.push({ code: 'refresh-failed', text: known })
    } else {
      items.push({ code: 'refresh-failed', text: `${TLE_REASON_COPY['refresh-failed']}（${String(err)}）` })
    }
  }

  return { items, unknown, lines: items.map((it) => it.text) }
}

/**
 * 卫星模块的状态机（与 resolveDataStatus 平行，但以 TLE 纪元/来源契约为准）。
 * 输入同时接受新字段（tleStatus / tleSource / tleDegradedReasons / tleSourceNotes /
 * tleMeta / tleDropped / tleRefreshError）与旧字段（tleWarn / tleExpired / tleAge）。
 * 返回除 statusCopy 的字段外，额外给出 live / reasons / unknown / sourceLabel。
 * 铁律：只有 fresh 且无任何降级/快照信号时 live 才为 true。
 */
export function tleStatusCopy(input = {}) {
  const i = input || {}
  const count = Number.isFinite(Number(i.count)) ? Number(i.count) : 0
  const now = finiteOrNull(i.now) ?? Date.now()
  const updatedAt = finiteOrNull(i.updatedAt)
  const tleAge = finiteOrNull(i.tleAge)
  const rawStatus = i.tleStatus ?? i.status
  const tleStatus = typeof rawStatus === 'string' ? rawStatus : null
  const rawSource = i.tleSource ?? i.source
  const tleSource = typeof rawSource === 'string' ? rawSource : null
  const rawMeta = i.tleMeta ?? i.meta
  const meta = rawMeta && typeof rawMeta === 'object' ? rawMeta : null
  const error = i.error ?? null
  const refreshError = i.refreshError ?? i.tleRefreshError ?? null
  const loading = !!i.loading || tleStatus === 'loading'
  const refreshing = !!i.refreshing
  const skew = finiteOrNull(i.clockSkewMs)
  const skewStale = skew != null && Math.abs(skew) > 60e3

  const info = describeTleReasons({
    reasons: i.degradedReasons ?? i.tleDegradedReasons,
    notes: i.sourceNotes ?? i.tleSourceNotes,
    dropped: i.dropped ?? i.tleDropped,
    refreshError,
    retryAfterS: i.retryAfterS ?? i.tleRetryAfterS,
    workerStaleAgeMs: i.workerStaleAgeMs ?? i.staleAgeMs,
    age: tleAge,
  })

  // 快照态只看"数据本身"的时效:>24h 非实时、>7d 已过期(与 src/content/guides.js 的承诺一致)。
  // meta.source==='last-known-good' 只有在"上游失败、保留旧副本"时才算快照信号;
  // 构建期"快照仍新鲜、跳过下载"(upstream.outcome==='skipped')不是数据问题,不得压掉实时。
  const metaFallback = meta?.source === 'last-known-good' && meta?.upstream?.outcome !== 'skipped'
  // hook 已把年龄钳到 ≥0(数据超前属于时钟偏差,由 clockSkewMs 表达)
  const ageOverLive = tleAge != null && !isLiveAge(tleAge)
  const expiredLike = tleStatus === 'expired' || !!i.tleExpired
    || (tleAge != null && tleAge > TLE_POLICY.EXPIRE_MS)
  const snapshotLike = tleStatus === 'stale' || tleStatus === 'expired' || !!i.stale
    || !!i.tleWarn || !!i.tleExpired || ageOverLive || metaFallback
  // 降级判定只有三个来源,且必须与架构侧一致:
  //   1) loader 自己算出的 degraded 标志;
  //   2) 架构侧 DEGRADING_REASONS 里的原因码(纯信息性 note 如 worker-cache-hit /
  //      worker-upstream-dedup,以及纯时效码如 snapshot-stale,都**不**降级 ——
  //      否则会盖掉"历史快照"态,或把边缘缓存命中说成降级);
  //   3) 未知原因码:看不懂 ≠ 没问题,一律降级,绝不显示实时。
  const allCodes = [
    ...asCodeList(i.degradedReasons ?? i.tleDegradedReasons),
    ...asCodeList(i.sourceNotes ?? i.tleSourceNotes),
  ]
  const hasDegradingCode = allCodes.some((c) => TLE_DEGRADING_REASONS.has(c))
  // 数据仍在实时口径内时,来源刷新失败只是备注:不得升级成"历史快照 · 更新失败"。
  const dataIsLive = !snapshotLike && !skewStale
  const hasSourceIssue = info.items.some((it) => SOURCE_ISSUE_CODES.has(it.code) || it.code === 'refresh-failed')
  const hasSourceFailure = info.items.some((it) => SOURCE_FAILURE_CODES.has(it.code))
  const degradedLike = !!i.degraded || hasDegradingCode || info.unknown.length > 0
    // 数据已经非实时(>24h)且刷新通道也坏了:旧数据 + 刷不动,才升级为降级;
    // 数据仍在 24 小时内时,来源失败绝不降级(这正是线上长期误报的根因)。
    || (hasSourceFailure && !dataIsLive)

  let code
  if (count === 0) {
    if (error) code = STATUS.ERROR
    else if (loading) code = STATUS.LOADING
    else code = STATUS.EMPTY
  } else if (error || (refreshError && !dataIsLive)) {
    code = STATUS.STALE_ERROR
  } else if (degradedLike) {
    code = STATUS.DEGRADED
  } else if (snapshotLike) {
    // 旧快照 + 后台在途：必须说"历史快照（正在尝试更新）"，绝不能落回 REFRESHING（实时）
    code = (loading || refreshing) ? STATUS.SNAPSHOT_UPDATING : STATUS.SNAPSHOT
  } else if (skewStale) {
    code = STATUS.STALE_DELAY
  } else if (loading || refreshing) {
    code = STATUS.REFRESHING
  } else {
    code = STATUS.READY
  }

  const when = timeText(updatedAt)
  const ageText = tleAge != null ? fmtAgeZh(tleAge) : null
  // 后台刷新失败的具体原因由详情列表统一给出（一次），标题只摘要“更新失败”，避免中英文重复
  const errText = error ? `：${error}` : refreshError ? '：后台更新失败' : ''
  const live = code === STATUS.READY || code === STATUS.REFRESHING
  // 实时口径内的细节说明:如实告诉用户"这是 N 小时前的快照",后台失败时再补一句来源备注
  const liveDetail = hasSourceIssue
    ? `星历纪元${ageText ? ` ${ageText}前` : ''}，仍在 24 小时实时口径内；后台更新未成功，具体原因见下方说明。`
    : (ageText && tleAge != null && tleAge >= 3600e3
      ? `星历纪元 ${ageText}前，在 24 小时实时口径内。`
      : '')
  let badge = '状态未知'
  let headline = '数据状态未知'
  let detail = '请稍后重试或刷新页面。'
  let alert = false

  switch (code) {
    case STATUS.READY:
      badge = '实时数据'
      headline = when ? `更新于 ${when}` : '数据已就绪'
      detail = liveDetail
      break
    case STATUS.REFRESHING:
      badge = '实时数据'
      headline = when ? `更新于 ${when} · 正在刷新…` : '正在刷新…'
      detail = liveDetail
      break
    case STATUS.LOADING:
      badge = '加载中'
      headline = '正在加载数据…'
      detail = '首次加载星历数据可能需要数秒；若长时间无响应，可点击右上角刷新重试。'
      break
    case STATUS.EMPTY:
      badge = '暂无数据'
      headline = '暂无数据'
      detail = emptyHint('satellite')
      break
    case STATUS.ERROR:
      badge = '加载失败'
      headline = `请求失败${errText}`
      detail = '尚未获取到任何星历数据。可点击"重试"，系统也会自动重试。'
      alert = true
      break
    case STATUS.STALE_ERROR:
      badge = '历史快照 · 更新失败'
      headline = `历史快照（非实时）· 更新失败${errText}`
      detail = `当前仍使用${ageText ? ` ${ageText}前的` : ''}旧星历副本，不是实时数据；可点击"重试"重新获取。`
      alert = true
      break
    case STATUS.DEGRADED:
      badge = '降级数据'
      headline = expiredLike ? '数据可信度降级（星历已过期）' : '数据可信度降级（非实时）'
      // detail 只给一句摘要：完整原因由面板的 ul.gp-reason-list 承担，避免读屏读两遍
      detail = info.unknown.length
        ? '当前数据可信度降级（含未识别的状态码），不是实时数据；具体原因见下方说明。'
        : '当前数据可信度降级，不是实时数据；具体原因见下方说明。'
      break
    case STATUS.SNAPSHOT:
      badge = '历史快照'
      headline = '历史快照（非实时）'
      detail = `当前使用${ageText ? ` ${ageText}前的` : ''}星历快照副本，不是实时数据；位置由本地 SGP4 推算。`
      break
    case STATUS.SNAPSHOT_UPDATING:
      badge = '历史快照'
      headline = '历史快照（非实时）· 正在尝试获取更新数据…'
      detail = `当前使用${ageText ? ` ${ageText}前的` : ''}星历快照副本，不是实时数据；正在后台尝试获取更新。`
      break
    case STATUS.STALE_DELAY:
      badge = '数据延迟'
      headline = `数据延迟：星历已 ${ageText || '较久'}未更新`
      detail = `当前显示的是${when ? ` ${when} 的` : ''}推算结果，不是实时观测。`
      break
    default:
      break
  }

  let sourceLabel
  const snapshotFallback = info.items.some((it) => it.code === 'worker-source-snapshot')
  const workerCache = typeof i.workerCache === 'string' ? i.workerCache.toUpperCase() : null
  if (tleSource === 'worker') {
    sourceLabel = snapshotFallback ? '数据来源：Worker 服务（站点构建快照兜底）' : '数据来源：Worker 服务'
    // X-Cache 契约:回源进入来源说明;HIT / STALE 已由原因列表展示(含副本年龄),不重复堆叠。
    if (!snapshotFallback && workerCache === 'MISS') sourceLabel += '（本次回源）'
  }
  else if (tleSource === 'local') sourceLabel = '数据来源：本地快照'
  else if (meta?.source === 'last-known-good') {
    sourceLabel = meta?.upstream?.outcome === 'skipped'
      ? '数据来源：CelesTrak 快照（构建期快照仍新鲜，未重复下载）'
      : '数据来源：本地最后可用副本'
  }
  else if (meta?.source === 'celestrak') sourceLabel = '数据来源：CelesTrak 快照'
  else sourceLabel = '数据来源：TLE 快照'

  const tone = TONES[code] || 'muted'
  return {
    code, tone, badgeClass: BADGE_CLASS[tone], badge, live, headline, detail, alert,
    reasons: info.items, unknown: info.unknown, lines: info.lines, sourceLabel,
  }
}

// ── 地图视口内边距：按真实 DOM 测量，避免目标被顶栏/面板遮住 ──────────
const numOr = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)

/**
 * 计算 fitBounds / 控件避让所需的 padding。
 * - top    = 实测顶栏高度 + 16（窄屏顶栏变两行时自动跟随）
 * - sheet  = 面板是否贴底（占满宽度）→ 用 bottom；否则用 left（面板右边缘 + 24）
 * - controlBottom = 右下 MapLibre 控件需要上移的像素（桌面为 0）
 * 缺少测量时回退到启发式，绝不抛错。
 */
export function computeViewportInsets(input = {}) {
  const {
    panelRect = null,
    viewportWidth = null,
    viewportHeight = null,
    headerHeight = null,
  } = input || {}
  const vw = numOr(viewportWidth, 1280)
  const vh = numOr(viewportHeight, 800)
  const GAP = 16
  const top = Math.round(Math.max(0, numOr(headerHeight, 64)) + GAP)
  const maxBottom = Math.round(vh * 0.6)

  const rect = panelRect && typeof panelRect === 'object' ? panelRect : null
  const rw = rect ? Math.max(0, numOr(rect.width, 0)) : 0
  const rh = rect ? Math.max(0, numOr(rect.height, 0)) : 0
  const rr = rect ? Math.max(0, numOr(rect.right, 0)) : 0
  const sheet = rect ? rw >= vw * 0.8 : vw <= 860

  let left
  let right
  let bottom
  let controlBottom
  if (sheet) {
    const h = rect ? rh : Math.round(vh * 0.46)
    bottom = Math.min(maxBottom, Math.round(h + GAP))
    // 控件必须留在面板之上；面板过高时也要给地图留出可操作区域
    controlBottom = Math.max(0, Math.min(Math.round(h + GAP), vh - top - 96))
    left = 16
    right = 16
  } else {
    left = rr > 0 ? Math.round(rr + 24) : 24
    right = 48
    bottom = Math.min(maxBottom, 48)
    controlBottom = 0
  }

  // 顶栏 + 面板不得吞掉整张地图
  if (top + bottom >= vh) bottom = Math.max(0, Math.floor(vh - top - 1))

  return { top, bottom, left, right, sheet, controlBottom }
}

/**
 * 把实测出来的偏移写到 MapLibre 右下控件容器上（内联样式优先于样式表的 --sheet-h）。
 * 没有测量值时清除内联样式，回退到视觉专家的 CSS。
 */
export function applyControlOffset(el, insets) {
  if (!el || !el.style) return false
  const px = insets && Number.isFinite(Number(insets.controlBottom)) ? Math.round(Number(insets.controlBottom)) : null
  // 桌面端不需要避让（0）：清除内联样式，保留样式表里的安全区内边距
  if (px == null || px <= 0) {
    el.style.removeProperty?.('bottom')
    return false
  }
  el.style.bottom = `${px}px`
  return true
}

// ── 播报口径：状态块自带 role="alert" 时不再重复写入 LiveRegion ─────────
/**
 * 唯一播报通道的入口。面板展开且状态块会以 role="alert" 播报时返回空串，
 * 避免同一句状态被读屏读两遍；面板收起（状态块 hidden）时仍由 LiveRegion 播报。
 */
export function announceFor(status, { modeLabel = '', panelOpen = true } = {}) {
  const headline = status?.headline
  if (!headline) return ''
  if (status?.alert && panelOpen) return ''
  return `${modeLabel ? `${modeLabel}：` : ''}${headline}`
}

// ── 数据换新后的选中项对账（纯逻辑） ───────────────────────────────────
/**
 * 数据从旧快照升级为新一份时，保持选中项指向新对象；确实消失时明确取消。
 * - candidates：面板列表（只含地平线以上的目标）
 * - exists    ：以完整星历为准的存在性探针（列表里没有 ≠ 数据里没有）
 * - idOf      ：稳定 id 提取器（默认 norad / id；地震可传 q => q.id，船舶可传 mmsi）
 * 返回 { next, changed, cleared }
 */
export function reconcileSelection(current, candidates, { exists = true, idOf = (o) => o?.norad ?? o?.id } = {}) {
  if (!current) return { next: null, changed: false, cleared: false }
  const list = Array.isArray(candidates) ? candidates : []
  const key = idOf(current)
  const hit = list.find((c) => c && idOf(c) === key)
  if (hit && hit !== current) return { next: hit, changed: true, cleared: false }
  if (!hit && exists === false) return { next: null, changed: true, cleared: true }
  return { next: current, changed: false, cleared: false }
}
