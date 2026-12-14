// Worker 响应头契约的统一解析（A-38）。
//
// 浏览器在 CORS 场景下只有出现在 Access-Control-Expose-Headers 的头才能被读取；
// 这里不重复名单，只负责把收到的值解析成稳定的前端信号，供 TLE / 航班 / 台风共用：
//   Retry-After  秒数或 HTTP 日期 → 建议等待秒数
//   X-Cache      HIT / MISS / STALE（大小写不敏感）
//   X-Cache-Age  秒 → 毫秒（边缘副本已存放时长；缺失/非法必须是 null，不能伪造 0）
//   X-Stale      '1' / true
//   X-Stale-Age  秒 → 毫秒（头缺失必须是 null，不能变成“刚存下的副本”）
//   X-Source     上游来源标识（primary / fallback / adsb.lol / …）
//   X-Upstream-* 备用上游与失败原因码

// 强制刷新用的 fetch cache 模式;独立成常量,避免被“原因码扫描”当成业务原因码
export const NO_STORE = 'no-store'

const headerGet = (headers, name) => {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    try { return headers.get(name) } catch { return null }
  }
  if (typeof headers === 'object') {
    if (headers[name] != null) return headers[name]
    const lower = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return headers[key]
    }
  }
  return null
}

/** 解析 Retry-After：整数/小数的秒数，或 HTTP 日期。无法解析返回 null。 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null
  const raw = String(value).trim()
  if (!raw) return null
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw)
    return Number.isFinite(n) ? Math.max(0, Math.ceil(n)) : null
  }
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.ceil((at - now) / 1000))
}

/** 读取一组 Worker 响应头；所有字段缺失时为 null/false，绝不伪造 0。 */
export function readWorkerHeaders(headers, { now = Date.now() } = {}) {
  const cacheRaw = headerGet(headers, 'X-Cache')
  const cache = cacheRaw ? String(cacheRaw).trim().toUpperCase() : null
  const staleRaw = headerGet(headers, 'X-Stale')
  const stale = staleRaw === '1' || staleRaw === 1 || staleRaw === true || cache === 'STALE'
  const ageRaw = headerGet(headers, 'X-Stale-Age')
  const ageSec = ageRaw == null || ageRaw === '' ? NaN : Number(ageRaw)
  const cacheAgeRaw = headerGet(headers, 'X-Cache-Age')
  const cacheAgeSec = cacheAgeRaw == null || String(cacheAgeRaw).trim() === '' ? NaN : Number(cacheAgeRaw)
  const sourceRaw = headerGet(headers, 'X-Source')
  const upstreamRaw = headerGet(headers, 'X-Upstream-Name')
  const upstreamErrorRaw = headerGet(headers, 'X-Upstream-Error')
  return {
    cache,
    stale,
    staleAgeMs: Number.isFinite(ageSec) ? Math.max(0, ageSec) * 1000 : null,
    cacheAgeMs: Number.isFinite(cacheAgeSec) && cacheAgeSec >= 0 ? cacheAgeSec * 1000 : null,
    source: sourceRaw == null || String(sourceRaw).trim() === '' ? null : String(sourceRaw).trim(),
    upstreamName: upstreamRaw == null ? null : String(upstreamRaw).trim().toLowerCase(),
    upstreamError: upstreamErrorRaw == null ? null : String(upstreamErrorRaw).trim(),
    retryAfterS: parseRetryAfter(headerGet(headers, 'Retry-After'), now),
  }
}

export { headerGet }
