// TLE 纪元统计与新鲜度分级(纯函数,零依赖)。
// 构建脚本(scripts/tle-snapshot.mjs)与前端 hooks 共用同一套判定,
// 避免"构建认为新鲜、前端认为过期"的漂移,也避免两边各自实现一套守卫。
//
// 关键设计(源于线上真实故障):
//   CelesTrak active 组里存在个别纪元明显超前的记录(实测 NORAD 25867 "CXO",
//   纪元比全组 p99 超前 16.7h~38.8h)。若用 max(纪元) 做新鲜度/合法性判断,
//   单条离群记录就能让整份快照被判"纪元位于未来"而硬失败,
//   也能让一份过期数周的快照被误判为"仍新鲜"而永远跳过下载。
//   因此:参考纪元一律用稳健统计量(跳过最大的 max(1, 1%) 个值后的最大值),
//   严重未来记录单独隔离并显式上报,主体(中位数)整体超前才判定为不可用。

export const HOUR = 3600e3
export const DAY = 86400e3

export const TLE_POLICY = {
  // FRESH_MS:本地快照"仍够新、无需回源"的阈值(超过它才去请求 Worker 刷新)。
  // 它只决定"要不要去刷新",不决定"徽标怎么说" —— 两者混用正是线上长期误报
  // 「非实时」的根因之一(CI 每 6 小时重建,快照年龄在 6h 上下抖动)。
  FRESH_MS: 6 * HOUR,
  // WARN_MS:徽标口径的"实时 / 非实时"分界(与 src/content/guides.js 的承诺一致)。
  // ≤24h 视为实时(附「快照 N 小时前」细节),>24h 非实时,>7d 已过期。
  WARN_MS: 24 * HOUR,
  EXPIRE_MS: 7 * DAY,
  HARD_STALE_MS: 180 * DAY,
  CLOCK_SKEW_TOLERANCE_MS: 15 * 60e3,
  SEVERE_FUTURE_MS: 24 * HOUR,
  REFRESH_MS: 2 * HOUR,
  LOCAL_TIMEOUT_MS: 30000,
  META_TIMEOUT_MS: 8000,
  // Worker 上游计划的镜像常量:必须与 worker/worker.js 的 UPSTREAM['/tle'] / ['/satcat']
  // 保持一致(由 tests/tle-budget.test.js 锁定)。
  WORKER_UPSTREAM_TIMEOUT_MS: 30000,
  WORKER_UPSTREAM_ATTEMPTS: 2,
  WORKER_UPSTREAM_RETRY_DELAY_MS: 500,
  // /tle 备用源(站点构建快照)的镜像预算:与 worker/worker.js 的 TLE_FALLBACK_PLAN 一致
  WORKER_FALLBACK_TIMEOUT_MS: 15000,
  WORKER_FALLBACK_ATTEMPTS: 1,
  WORKER_FALLBACK_RETRY_DELAY_MS: 0,
  // Worker 刷新失败后的客户端退避:避免每个访客每次进页面都对着已死的上游打一次 40s 的 502。
  // 指数退避(10min → 20min → 40min,上限 60min);用户点 ⟳ 强制重试不受限制。
  WORKER_BACKOFF_MS: 10 * 60e3,
  WORKER_BACKOFF_MAX_MS: 60 * 60e3,
  // 边缘排队 + 传输 + 序列化余量
  WORKER_OVERHEAD_MS: 5000,
}

// Worker 回源的最坏合法时延:主源(超时 × 尝试 + 重试间隔)+ 备用源
export function workerUpstreamBudgetMs(policy = TLE_POLICY) {
  const primary = policy.WORKER_UPSTREAM_TIMEOUT_MS * policy.WORKER_UPSTREAM_ATTEMPTS
    + policy.WORKER_UPSTREAM_RETRY_DELAY_MS * (policy.WORKER_UPSTREAM_ATTEMPTS - 1)
  const fallback = policy.WORKER_FALLBACK_TIMEOUT_MS * policy.WORKER_FALLBACK_ATTEMPTS
    + policy.WORKER_FALLBACK_RETRY_DELAY_MS * (policy.WORKER_FALLBACK_ATTEMPTS - 1)
  return primary + fallback
}

// 前端等待上限必须覆盖 Worker 最坏时延(否则会在 Worker 仍在合法重试时提前 abort,
// 把"上游变慢"误判成 worker-failed),同时必须有界(不得无限等待)。
TLE_POLICY.WORKER_TIMEOUT_MS = workerUpstreamBudgetMs(TLE_POLICY) + TLE_POLICY.WORKER_OVERHEAD_MS
TLE_POLICY.SATCAT_TIMEOUT_MS = TLE_POLICY.WORKER_TIMEOUT_MS

// TLE 校验和:前 68 列中数字累加,'-' 记 1,其余记 0,取模 10
export function tleChecksum(line68) {
  let sum = 0
  for (const ch of line68) {
    if (ch >= '0' && ch <= '9') sum += Number(ch)
    else if (ch === '-') sum += 1
  }
  return sum % 10
}

// 兼容既有导出与测试:宽松解析第 1 行第 19-32 列纪元(YYDDD.DDDDDDDD)
export function tleEpochMs(l1) {
  const yy = parseInt(l1.slice(18, 20), 10)
  const doy = parseFloat(l1.slice(20, 32))
  if (!Number.isFinite(yy) || !Number.isFinite(doy)) return NaN
  const year = yy < 57 ? 2000 + yy : 1900 + yy
  return Date.UTC(year, 0, 1) + (doy - 1) * DAY
}

// 严格解析第 1 行:列宽、字段形状、纪元范围、校验和全部通过才算合法记录。
// 目的:任何"以 '1 ' 开头的垃圾行"都不得产生纪元(历史上正是这类误解析
// 造出过"纪元位于未来"的假阳性)。
export function parseTleLine1(line) {
  if (typeof line !== 'string' || line.length < 69) return null
  if (line[0] !== '1' || line[1] !== ' ') return null
  const satnum = line.slice(2, 7)
  if (!/^[0-9A-Z]{5}$/.test(satnum)) return null
  if (!/^[A-Z ]$/.test(line[7]) || line[8] !== ' ') return null
  const yyRaw = line.slice(18, 20)
  if (!/^\d{2}$/.test(yyRaw)) return null
  const dayRaw = line.slice(20, 32)
  if (!/^\s*\d{1,3}\.\d{1,8}$/.test(dayRaw)) return null
  const doy = Number(dayRaw.trim())
  if (!(doy >= 1 && doy < 367)) return null
  if (!/^\d$/.test(line[68])) return null
  if (tleChecksum(line.slice(0, 68)) !== Number(line[68])) return null
  const yy = Number(yyRaw)
  const year = yy < 57 ? 2000 + yy : 1900 + yy
  return { satnum, epochMs: Date.UTC(year, 0, 1) + (doy - 1) * DAY }
}

export function isSevereFuture(epochMs, now, policy = TLE_POLICY) {
  return epochMs - now > policy.SEVERE_FUTURE_MS
}

// 稳健统计:p99 定义为"跳过最大的 max(1, floor(n*1%)) 个值后的最大值",
// 小样本下也至少跳过 1 个 —— 单条离群记录永远无法污染参考纪元。
export function summarizeEpochs(epochs) {
  const n = epochs.length
  if (!n) return { count: 0, minMs: 0, medianMs: 0, p99Ms: 0, maxMs: 0 }
  const sorted = [...epochs].sort((a, b) => a - b)
  const skipTop = Math.max(1, Math.floor(n * 0.01))
  return {
    count: n,
    minMs: sorted[0],
    medianMs: sorted[Math.floor((n - 1) / 2)],
    p99Ms: sorted[Math.max(0, n - 1 - skipTop)],
    maxMs: sorted[n - 1],
  }
}

// 分级:返回展示用状态 + 是否可用 + 降级原因码(稳定字符串,前端可直接消费)。
// 状态口径严格对齐 src/content/guides.js 的承诺:
//   age ≤ WARN_MS(24h) → fresh(实时) / >24h → stale(非实时) / >7d → expired(已过期)。
// 注意:FRESH_MS(6h)只用于"要不要回源刷新",不再参与状态分级 ——
// 否则 CI 每 6 小时重建的快照在每个周期的后半段都会被判成"非实时"。
export function classifyTle({ summary, now, policy = TLE_POLICY }) {
  if (!summary || !summary.count) {
    return { status: 'empty', usable: false, referenceEpochMs: 0, ageMs: Infinity, clockSkewMs: 0, reasons: ['empty'] }
  }
  const reasons = []
  const referenceEpochMs = summary.p99Ms
  const ageMs = now - referenceEpochMs
  const clockSkewMs = summary.medianMs - now
  let usable = true

  // 主体(中位数)整体超前 → 时钟偏差或上游整体错乱:不可用,绝不静默接受
  if (clockSkewMs > policy.CLOCK_SKEW_TOLERANCE_MS) {
    reasons.push('clock-skew')
    usable = false
  }
  // 参考纪元(p99)超前 → 至少 1% 的记录位于未来,已超出"个别离群"范畴
  if (referenceEpochMs - now > policy.CLOCK_SKEW_TOLERANCE_MS && !reasons.includes('clock-skew')) {
    reasons.push('future-reference')
    usable = false
  }

  let status = 'fresh'
  if (ageMs > policy.EXPIRE_MS) {
    status = 'expired'
    reasons.push('snapshot-expired')
  } else if (ageMs > policy.WARN_MS) {
    status = 'stale'
  }
  if (ageMs > policy.WARN_MS && status !== 'expired') reasons.push('snapshot-stale')
  if (ageMs > policy.HARD_STALE_MS) {
    reasons.push('snapshot-too-old')
    usable = false
  }

  return { status, usable, referenceEpochMs, ageMs, clockSkewMs, reasons }
}

// 徽标口径:参考纪元年龄是否仍在"实时"窗口内(≤ WARN_MS)。
// 交互层与 loader 共用这一判定,避免两边各写一份阈值。
export function isLiveAge(ageMs, policy = TLE_POLICY) {
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= policy.WARN_MS
}

const META_SOURCES = ['celestrak', 'last-known-good']
const META_STATUS = ['fresh', 'stale', 'expired']

// 元数据校验:结构不合格一律丢弃(元数据只是辅助信息,纪元统计才是权威),
// 避免"伪造/过期的元数据"把过期快照包装成实时。
export function parseTleMeta(raw) {
  if (raw == null) return null
  let m
  try {
    m = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null
  if (m.schema !== 1) return null
  if (!META_SOURCES.includes(m.source)) return null
  if (!META_STATUS.includes(m.status)) return null
  if (!Number.isInteger(m.records) || m.records < 0) return null
  if (!Number.isFinite(m.referenceEpochMs)) return null
  if (typeof m.degraded !== 'boolean') return null
  if (!Array.isArray(m.degradedReasons)) return null
  return {
    schema: 1,
    source: m.source,
    status: m.status,
    records: m.records,
    referenceEpochMs: m.referenceEpochMs,
    degraded: m.degraded,
    degradedReasons: m.degradedReasons.filter((r) => typeof r === 'string'),
    generatedAt: typeof m.generatedAt === 'string' ? m.generatedAt : null,
    clockSkewMs: Number.isFinite(m.clockSkewMs) ? m.clockSkewMs : 0,
    quarantined: Array.isArray(m.quarantined) ? m.quarantined : [],
    upstream: m.upstream && typeof m.upstream === 'object' ? m.upstream : null,
  }
}
