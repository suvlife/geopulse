// 前端等待预算的唯一事实来源（A-11）。
//
// 每个值都必须 ≥ Worker 对应端点的最坏合法时延，否则前端会在 Worker/上游仍在
// 合法重试或回退时提前 abort，把“上游变慢”误判成“请求失败”：
//   · /flights        主源 9s + 备源 9s                     = 18s → 20s
//   · /typhoon/list   主源 9s + 上一年回退 9s                = 18s → 20s
//   · /typhoon/detail Worker 上游 9s                         =  9s → 12s
// /tle 的预算仍由 src/hooks/tleStats.js 的 TLE_POLICY 计算（tests/tle-budget.test.js 锁定），
// 这里只镜像导出，方便契约测试统一核对，不另存一份可漂移的数字。
import { TLE_POLICY } from './tleStats.js'

export const FRONTEND_TIMEOUTS = Object.freeze({
  flights: 20000,
  typhoonList: 20000,
  typhoonDetail: 12000,
  // 与 tleLoader 使用的 Worker 等待上限一致（含主源重试 + 备用源 + 余量）
  tle: TLE_POLICY.WORKER_TIMEOUT_MS,
  satcat: TLE_POLICY.SATCAT_TIMEOUT_MS,
})

// ── Retry-After 等待窗口门控（A-38）────────────────────────────────────
// 上游明确要求等待时，自动轮询 / visibility 恢复在窗口内不得继续打上游；
// 手动刷新由调用方显式绕过（manual=true）。纯函数便于单测。
export function retryAfterUntil(now, retryAfterS) {
  const s = retryAfterS == null || retryAfterS === '' ? NaN : Number(retryAfterS)
  if (!Number.isFinite(s) || s <= 0) return null
  const n = Number(now)
  if (!Number.isFinite(n)) return null
  return n + s * 1000
}

/** 当前是否仍在 Retry-After 等待窗口内（true = 应推迟自动请求）。 */
export function isRetryDeferred(now, retryUntil) {
  if (retryUntil == null || retryUntil === '') return false
  const until = Number(retryUntil)
  const n = Number(now)
  return Number.isFinite(n) && Number.isFinite(until) && n < until
}
