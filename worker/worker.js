// GeoPulse 数据代理:统一 CORS + 边缘缓存,前端只访问本 Worker
// /flights?lat=&lon=&dist=   实时航班(adsb.lol 主源,adsb.fi 备源,边缘缓存 180s)
//                            缓存未命中时"搭便车"把区域内飞机位置交给 TrailHub DO 串行记入 KV
// /trail?icao24=&lat=&lon=   服务端历史轨迹(KV,只要有访客看过该区域就有积累)
// /route?callsign=           航线信息:航司/起降机场(adsbdb,缓存 24h)
// /photo?hex=                飞机照片(planespotters 要求合规 UA,必须代理,缓存 24h)
// /typhoon/list?year=        台风列表(istrongcloud 年度文件,缓存 300s,跨年自动回退)
// /typhoon/detail?id=        台风详情(istrongcloud,缓存 300s)
// /tle?group= /satcat        卫星 TLE / 卫星档案(CelesTrak 主源 + 站点快照兜底,服务端代理)
// /ais                       AIS WebSocket(aisstream,DO 单例复用,Key 仅存 Worker secret)

import { prepareTrailPlanes, TRAIL_HUB_OBJECT_NAME } from './TrailHub.js'
import { AIS_ERROR_CATEGORIES, AIS_DATA_KINDS } from './AISHub.js'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  // Retry-After 必须在 CORS 白名单里,否则跨域前端读不到 503 去重响应的退避秒数(A-38)
  'Access-Control-Expose-Headers': 'X-Cache, X-Cache-Age, X-Source, X-Stale, X-Stale-Age, X-Upstream-Error, X-Upstream-Name, Retry-After',
  'Access-Control-Max-Age': '86400',
}

// 缓存键带版本号:上游/格式变更或旧条目有问题时可整体失效
const CACHE_VERSION = 'v3'
const cacheKeyFor = (upstreamUrl) =>
  new Request(`https://cache.geopulse.internal/${CACHE_VERSION}?u=${encodeURIComponent(upstreamUrl)}`)
// 最后已知良好副本:与新鲜缓存分键存放,只在回源失败时兜底,并显式标记 stale
const staleCacheKeyFor = (upstreamUrl) =>
  new Request(`https://cache.geopulse.internal/${CACHE_VERSION}?u=${encodeURIComponent(upstreamUrl)}&stale=1`)

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', ...CORS, ...extra },
  })

// 可审计的上游计划(测试直接断言这些值,防止回退成硬编码 9000ms)。
// /tle 与 /satcat 的上游响应是 2~3MB,CelesTrak 对数据中心 IP 常常需要 10s 以上,
// 旧的 9000ms 硬超时会让 /tle 稳定返回 502 TimeoutError(线上实测 9.6s 即 502)。
// /flights 的 9000ms 是每个源各自的预算,主源 + 备源最坏 18s(A-11 契约)。
export const UPSTREAM = {
  '/flights': { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
  '/route': { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
  '/photo': { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
  '/typhoon/list': { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
  '/typhoon/detail': { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
  '/tle': { timeoutMs: 30000, attempts: 2, staleTtl: 604800, retryDelayMs: 500 },
  '/satcat': { timeoutMs: 30000, attempts: 2, staleTtl: 604800, retryDelayMs: 500 },
}

// /tle 备用源(站点构建快照)的独立预算:主源失败后才轮到它,必须显著短于主源,
// 否则前端等待上限会被拉长到不可接受(前端镜像常量见 src/hooks/tleStats.js)。
export const TLE_FALLBACK_PLAN = { timeoutMs: 15000, attempts: 1, staleTtl: 604800, retryDelayMs: 0 }

// /satcat 站点快照兜底(与 /tle 同款,但预算更短):前端 SATCAT_TIMEOUT_MS 仍覆盖
// 30s×2+500ms 主源 + 12s 快照 = 72.5s < 75.5s(A-11/A-34)。
export const SATCAT_FALLBACK_PLAN = { timeoutMs: 12000, attempts: 1, staleTtl: 604800, retryDelayMs: 0 }

// 单个上游计划的最坏合法时延:超时 × 尝试 + 重试间隔
export const upstreamWorstCaseMs = (plan) =>
  plan.timeoutMs * Math.max(1, plan.attempts || 1)
  + (plan.retryDelayMs || 0) * (Math.max(1, plan.attempts || 1) - 1)

// 各端点全链路最坏时延:前端超时常量(src/hooks/timeouts.js)必须覆盖这些值
export const tleWorstCaseMs = () => upstreamWorstCaseMs(UPSTREAM['/tle']) + upstreamWorstCaseMs(TLE_FALLBACK_PLAN)
export const satcatWorstCaseMs = () => upstreamWorstCaseMs(UPSTREAM['/satcat']) + upstreamWorstCaseMs(SATCAT_FALLBACK_PLAN)
// 主源失败或空结果后还会再打备源,两份预算都要计入
export const flightsWorstCaseMs = () => upstreamWorstCaseMs(UPSTREAM['/flights']) + upstreamWorstCaseMs(UPSTREAM['/flights'])
// 台风列表主源失败会回退上一年文件,两份 9s 计划
export const typhoonListWorstCaseMs = () => upstreamWorstCaseMs(UPSTREAM['/typhoon/list']) + upstreamWorstCaseMs(UPSTREAM['/typhoon/list'])
export const typhoonDetailWorstCaseMs = () => upstreamWorstCaseMs(UPSTREAM['/typhoon/detail'])

const DEDUP_RE = /has not updated|too many requests/i
const delay = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())

// 统计 TLE 记录数(第 1 行 + 紧随其后的第 2 行),用来识别被截断的上游响应。
// 上游 522/超时后可能返回"200 但只吐了一半"的响应体,只靠 minBytes 挡不住,
// 一旦写进边缘缓存就会被整站当成完整星历用满 2 小时。
export function countTleRecords(text) {
  const lines = text.split('\n')
  let n = 0
  for (let i = 0; i < lines.length - 1; i++) {
    const l1 = lines[i]
    if (l1.charCodeAt(0) !== 49 || l1[1] !== ' ') continue
    if (lines[i + 1].startsWith('2 ')) n++
  }
  return n
}

// stale 副本同时保留最近一次成功回源的来源,陈旧兜底时仍能如实显示
// “primary/fallback + 上游名”,而不是丢掉 X-Source/X-Upstream-Name(A-38)。
const staleCopy = (body, contentType, staleTtl, sourceHeaders = {}) => new Response(body, {
  status: 200,
  headers: {
    'Content-Type': contentType,
    'Cache-Control': `public, max-age=${staleTtl}`,
    'X-Stored-At': String(Date.now()),
    ...sourceHeaders,
  },
})

// 以规范化的 upstream URL 为缓存键;坐标已在调用方取整,全体用户共享同一份缓存
async function cachedProxy(upstreamUrl, ttl, ctx, opts = {}) {
  const {
    fallbackUrl = null,
    contentType = 'application/json',
    minBytes = 0,
    minRecords = 0,
    // 仅 /typhoon/list 启用:合法的空数组 "[]" 即使小于 minBytes 也视为有效响应
    allowEmptyArray = false,
    plan = { timeoutMs: 9000, attempts: 1, staleTtl: 0, retryDelayMs: 0 },
    // 浏览器侧 Cache-Control 与内部边缘 TTL 分离(A-07):
    // /tle 面向浏览器必须 no-cache(强制刷新/普通刷新都回源校验),
    // 但写入 caches.default 的副本仍用 ttl(7200s)控制边缘 TTL。
    browserCacheControl = null,
    // 多源回退:每个源可自带 contentType / minBytes / minRecords / plan / asStale。
    //   asStale=true 的源(站点构建快照)只写 stale 副本、响应显式标 STALE,
    //   绝不冒充"新鲜回源",也不污染 2h 的新鲜缓存。
    sources = null,
  } = opts
  const cache = caches.default
  const cacheKey = cacheKeyFor(upstreamUrl)
  const staleKey = plan.staleTtl ? staleCacheKeyFor(upstreamUrl) : null
  const hit = await cache.match(cacheKey)
  if (hit) {
    const out = new Response(hit.body, hit)
    out.headers.set('X-Cache', 'HIT')
    if (browserCacheControl) out.headers.set('Cache-Control', browserCacheControl)
    Object.entries(CORS).forEach(([k, v]) => out.headers.set(k, v))
    return out
  }

  const UA = 'GeoPulse/1.0 (satellite tracker; +https://geopulse.guofeng.me)'
  const targets = (sources && sources.length
    ? sources
    : [{ url: upstreamUrl, name: 'primary' }, ...(fallbackUrl ? [{ url: fallbackUrl, name: 'fallback' }] : [])]
  ).map((s, index) => ({
    name: s.name || (index === 0 ? 'primary' : 'fallback'),
    url: s.url,
    contentType: s.contentType ?? contentType,
    minBytes: s.minBytes ?? minBytes,
    minRecords: s.minRecords ?? minRecords,
    allowEmptyArray: s.allowEmptyArray ?? allowEmptyArray,
    asStale: Boolean(s.asStale),
    plan: s.plan ?? plan,
    index,
  }))
  let lastCode = 'UPSTREAM_NETWORK'
  let lastErr = 'upstream failed'
  let lastStatus = null
  let dedup = false

  outer:
  for (const target of targets) {
    const targetPlan = target.plan
    const maxAttempts = Math.max(1, targetPlan.attempts || 1)
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let up
      try {
        up = await fetch(target.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(targetPlan.timeoutMs) })
      } catch (e) {
        // 超时/网络错误:有限重试
        const isTimeout = /timeout|abort/i.test(`${e?.name || ''} ${e?.message || ''}`)
        lastCode = isTimeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK'
        lastErr = String(e)
        lastStatus = null
        if (attempt < maxAttempts) { await delay(targetPlan.retryDelayMs); continue }
        continue outer
      }

      if (up.status === 403) {
        // CelesTrak 去重:数据自上次成功下载后未更新,重试无意义
        const text = await up.text().catch(() => '')
        if (DEDUP_RE.test(text)) {
          dedup = true
          lastCode = 'UPSTREAM_DEDUP'
          lastErr = 'upstream has no new data'
          lastStatus = 403
          break outer
        }
        lastCode = 'UPSTREAM_HTTP'
        lastErr = 'upstream 403'
        lastStatus = 403
        continue outer
      }

      if (!up.ok) {
        lastCode = 'UPSTREAM_HTTP'
        lastErr = `upstream ${up.status}`
        lastStatus = up.status
        const retryable = up.status >= 500 || up.status === 429
        if (retryable && attempt < maxAttempts) { await delay(targetPlan.retryDelayMs); continue }
        continue outer
      }

      const ct = (up.headers.get('content-type') || '').toLowerCase()
      if (ct.includes('text/html')) {
        // 上游把错误页/维护页当 200 返回时,不要污染缓存(/tle、/satcat 的大响应尤其要防)
        lastCode = 'UPSTREAM_BAD_BODY'
        lastErr = 'upstream returned html'
        lastStatus = up.status
        continue outer
      }

      let body
      try {
        body = await up.arrayBuffer()
      } catch (e) {
        // 超时可能发生在 body 传输阶段:必须兜住,否则会抛出未捕获异常变成 500
        lastCode = 'UPSTREAM_BAD_BODY'
        lastErr = String(e)
        lastStatus = up.status
        if (attempt < maxAttempts) { await delay(targetPlan.retryDelayMs); continue }
        continue outer
      }
      if (body.byteLength < target.minBytes) {
        let emptyArrayOk = false
        if (target.allowEmptyArray) {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(body))
            emptyArrayOk = Array.isArray(parsed) && parsed.length === 0
          } catch {
            emptyArrayOk = false
          }
        }
        if (!emptyArrayOk) {
          lastCode = 'UPSTREAM_BAD_BODY'
          lastErr = `upstream too small (${body.byteLength})`
          lastStatus = up.status
          continue outer
        }
      }
      if (target.minRecords > 0) {
        const records = countTleRecords(new TextDecoder().decode(body))
        if (records < target.minRecords) {
          lastCode = 'UPSTREAM_BAD_BODY'
          lastErr = `upstream too few records (${records})`
          lastStatus = up.status
          continue outer
        }
      }

      const sourceHeader = target.index === 0 ? 'primary' : 'fallback'

      const sourceHeaders = { 'X-Source': sourceHeader, 'X-Upstream-Name': target.name }

      if (target.asStale) {
        // 兜底源(站点构建快照):只写 stale 副本,响应显式标 STALE + 上游失败原因码。
        // 这保证"有 stale 兜底机制却永远没有副本"的空壳状态不再出现:
        // 只要站点快照可达,/tle、/satcat 就一定有一份可用副本,并且绝不冒充实时回源。
        if (staleKey) ctx.waitUntil(cache.put(staleKey, staleCopy(body, target.contentType, plan.staleTtl, sourceHeaders)))
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': target.contentType,
            'X-Content-Type-Options': 'nosniff',
            ...CORS,
            'Cache-Control': 'no-store',
            'X-Cache': 'STALE',
            'X-Stale': '1',
            'X-Source': sourceHeader,
            'X-Upstream-Name': target.name,
            'X-Upstream-Error': lastCode,
          },
        })
      }

      const res = new Response(body, {
        status: 200,
        headers: {
          'Content-Type': target.contentType,
          'Cache-Control': browserCacheControl || `public, max-age=${ttl}`,
          'X-Content-Type-Options': 'nosniff',
          ...CORS,
          'X-Cache': 'MISS',
          'X-Source': sourceHeader,
          'X-Upstream-Name': target.name,
        },
      })
      // 写入 caches.default 的副本必须单独构造:浏览器侧 no-cache 不能连带把边缘 TTL 变成 0
      if (ttl >= 60) {
        const cached = new Response(body, {
          status: 200,
          headers: {
            'Content-Type': target.contentType,
            'Cache-Control': `public, max-age=${ttl}`,
            'X-Content-Type-Options': 'nosniff',
            ...CORS,
            'X-Cache': 'MISS',
            ...sourceHeaders,
          },
        })
        ctx.waitUntil(cache.put(cacheKey, cached))
      }
      // 任何一次成功回源都必须落下 stale 副本(兜底语义的前提是有副本)
      if (staleKey) ctx.waitUntil(cache.put(staleKey, staleCopy(body, target.contentType, plan.staleTtl, sourceHeaders)))
      return res
    }
  }

  // 回源失败:优先返回最后已知良好副本,并显式标记 stale(绝不冒充实时)
  if (staleKey) {
    const stale = await cache.match(staleKey)
    if (stale) {
      const storedAt = Number(stale.headers.get('X-Stored-At') || 0)
      const out = new Response(stale.body, stale)
      out.headers.set('X-Cache', 'STALE')
      out.headers.set('X-Stale', '1')
      out.headers.set('X-Stale-Age', String(storedAt ? Math.max(0, Math.round((Date.now() - storedAt) / 1000)) : 0))
      out.headers.set('X-Upstream-Error', lastCode)
      // 旧版本存下的 stale 副本没有来源头:明确标记为 stale,不要伪造 primary/fallback
      if (!out.headers.get('X-Source')) out.headers.set('X-Source', 'stale')
      if (!out.headers.get('X-Upstream-Name')) out.headers.set('X-Upstream-Name', 'stale')
      out.headers.set('Cache-Control', 'no-store')
      Object.entries(CORS).forEach(([k, v]) => out.headers.set(k, v))
      return out
    }
  }

  if (dedup) {
    // 上游"无新数据"是可用状态,不是网关错误:503 + Retry-After,前端可继续用本地快照
    return json({ error: lastErr, code: 'UPSTREAM_DEDUP' }, 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '1800',
    })
  }
  return json({ error: lastErr, code: lastCode, status: lastStatus }, 502, { 'Cache-Control': 'no-store' })
}

// /tle 备用源:站点构建快照(CI 每 6 小时从 CelesTrak 重建,随静态站分发)。
// 实测 2026-12-13:200 / 2.65 MB / 15,773 条 3LE(含名称行)/ 约 0.7s,
// 与 CelesTrak gp.php 的格式完全一致,前端无需任何适配。
// 可用 env.TLE_SNAPSHOT_ORIGIN 覆盖(自建部署时指向自己的静态站)。
export const DEFAULT_TLE_SNAPSHOT_ORIGIN = 'https://geopulse.guofeng.me'
const snapshotOrigin = (env) => {
  const raw = typeof env?.TLE_SNAPSHOT_ORIGIN === 'string' ? env.TLE_SNAPSHOT_ORIGIN.trim().replace(/\/+$/, '') : ''
  return /^https:\/\/[a-z0-9.-]+$/.test(raw) ? raw : DEFAULT_TLE_SNAPSHOT_ORIGIN
}

const TLE_CONTENT_TYPE = 'text/plain; charset=utf-8'
const TLE_MIN_BYTES = 10000
// active 组完整星历约 1.5 万条;低于 5000 条基本可以断定响应被截断或上游异常
const TLE_ACTIVE_MIN_RECORDS = 5000

// /satcat 站点快照与主源使用同一格式/体积守卫(约 6 万行 CSV,远大于 100 kB)
const SATCAT_CONTENT_TYPE = 'text/csv; charset=utf-8'
const SATCAT_MIN_BYTES = 100000

const GRID = (v) => Math.round(v * 2) / 2

// 搭便车记录:把一次上游响应里的飞机位置交给单例 TrailHub DO,
// 由 DO 串行执行 get→merge→put 并维护全局每日写入预算(A-31)。
// KV 键名/格式/600s 节流/150 架/60 点/6h TTL 均保持不变,旧航迹继续可读。
// 无 binding(本地测试/自建未配 DO)时明确跳过并只打印一次固定诊断,绝不无预算直写 KV。
let trailHubUnboundLogged = false
export async function recordTrails(env, cell, planes, now) {
  if (!Array.isArray(planes) || !planes.length) return
  let prepared
  try {
    prepared = prepareTrailPlanes(planes)
  } catch {
    console.warn('trail_prepare_failed')
    return
  }
  if (!prepared.length) return
  const hub = env?.TRAIL_HUB
  if (!hub || typeof hub.idFromName !== 'function' || typeof hub.get !== 'function') {
    if (!trailHubUnboundLogged) {
      trailHubUnboundLogged = true
      console.warn('trail_hub_unbound', { cell })
    }
    return
  }
  try {
    const id = hub.idFromName(TRAIL_HUB_OBJECT_NAME)
    const res = await hub.get(id).fetch('https://trail-hub.internal/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cell, now, planes: prepared }),
    })
    if (!res.ok) {
      console.warn('trail_hub_request_failed', { status: res.status })
      return
    }
    const out = await res.json().catch(() => null)
    if (out && out.ok === false) {
      console.warn('trail_record_rejected', { reason: out.skipped || out.error || 'unknown' })
    }
  } catch (e) {
    // 只记录错误类别,不记录机号/坐标明细;主响应已经返回,这里不能抛出
    console.warn('trail_hub_error', { name: typeof e?.name === 'string' ? e.name : 'Error' })
  }
}

const FLIGHT_UA = 'GeoPulse/1.0 (aircraft tracker; +https://geopulse.guofeng.me)'

// 元素级校验:过滤 null/缺字段/坐标越界/字段异常形状等元素,避免把非法项缓存 180s
// 或让下游(前端 normalize / TrailHub)对非对象/非预期原始类型属性抛错。
const isAbsentOrFiniteNumber = (v) => v == null || (typeof v === 'number' && Number.isFinite(v))
const isValidSquawk = (v) => {
  if (v == null) return true
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0) return false
    return /^[0-7]{1,4}$/.test(String(v))
  }
  if (typeof v !== 'string' || v.length > 16) return false
  const s = v.trim()
  // 空串/纯空白(上游 strips)视为未知 squawk,放行;否则仅接受 0-7 的 1~4 位八进制码
  return s === '' || /^[0-7]{1,4}$/.test(s)
}
const isValidFlightAircraft = (a) => {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false
  if (typeof a.hex !== 'string' || !a.hex.trim()) return false
  if (!Number.isFinite(a.lat) || Math.abs(a.lat) > 90) return false
  if (!Number.isFinite(a.lon) || Math.abs(a.lon) > 180) return false
  for (const key of ['flight', 'r', 't']) {
    if (a[key] != null && typeof a[key] !== 'string') return false
  }
  if (!isValidSquawk(a.squawk)) return false
  for (const key of ['gs', 'dst', 'baro_rate', 'track', 'true_heading', 'calc_track', 'seen_pos']) {
    if (!isAbsentOrFiniteNumber(a[key])) return false
  }
  if (a.alt_baro != null && a.alt_baro !== 'ground'
    && !(typeof a.alt_baro === 'number' && Number.isFinite(a.alt_baro))) return false
  if (a.emergency != null
    && (typeof a.emergency !== 'string' || a.emergency.length > 40 || !/^[\x20-\x7E]*$/.test(a.emergency))) {
    return false
  }
  return true
}

// 单次航班源请求:独立 AbortController + 可清理 timer(超时 9s,覆盖 fetch 与 body 读取)。
// 满足 A-11:每个源每次尝试最多 9s;取消/超时/成功都清理 timer,不留悬挂句柄。
function startFlightRequest(url, source) {
  const controller = new AbortController()
  const timeoutMs = UPSTREAM['/flights'].timeoutMs
  let timedOut = false
  let cancelled = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const promise = (async () => {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': FLIGHT_UA },
        signal: controller.signal,
      })
      if (!res.ok) {
        const status = res.status
        return {
          ok: false,
          ac: null,
          source: null,
          // 仅超时/网络/HTTP 5xx 可重试主源;403/429 等 4xx 不重试
          retryable: status >= 500,
          error: `${source} ${status}`,
        }
      }
      let data
      try {
        data = await res.json()
      } catch (e) {
        if (cancelled) return { ok: false, ac: null, source: null, retryable: false, cancelled: true, error: `${source} cancelled` }
        if (timedOut || e?.name === 'TimeoutError') {
          return { ok: false, ac: null, source: null, retryable: true, error: `${source} timeout` }
        }
        if (e?.name === 'SyntaxError') {
          // 200 但响应体不是合法 JSON:不算成功空结果,也不重试
          return { ok: false, ac: null, source: null, retryable: false, error: `${source} bad body` }
        }
        // 读取 body 阶段的网络中断/连接重置属于可重试网络错误
        return { ok: false, ac: null, source: null, retryable: true, error: `${source} network` }
      }
      const rawAc = Array.isArray(data?.ac)
        ? data.ac
        : Array.isArray(data?.aircraft)
          ? data.aircraft
          : null
      if (!rawAc) {
        // 200 但缺少合法数组:不得当作成功空结果缓存
        return { ok: false, ac: null, source: null, retryable: false, error: `${source} bad body` }
      }
      const ac = rawAc.filter(isValidFlightAircraft)
      return {
        ok: true,
        ac,
        source: ac.length ? source : null,
        retryable: false,
        error: null,
      }
    } catch (e) {
      if (cancelled) return { ok: false, ac: null, source: null, retryable: false, cancelled: true, error: `${source} cancelled` }
      if (timedOut || e?.name === 'TimeoutError') {
        return { ok: false, ac: null, source: null, retryable: true, error: `${source} timeout` }
      }
      return { ok: false, ac: null, source: null, retryable: true, error: `${source} network` }
    } finally {
      clearTimeout(timer)
    }
  })()
  return {
    promise,
    abort() {
      if (cancelled) return
      cancelled = true
      clearTimeout(timer)
      try { controller.abort() } catch {}
    },
  }
}

// 第二窗口:主源重试与备源并行,各自独立 9s 超时。
// 谁先返回非空有效数据就立即采用并中止另一个未完成请求;
// 快速 403/空数组不会抢走仍在进行中的慢成功,双方都结束后才判定失败。
function fetchFlightsParallel(primary, backup) {
  const primaryReq = startFlightRequest(primary, 'adsb.lol')
  const backupReq = startFlightRequest(backup, 'adsb.fi')
  return new Promise((resolve) => {
    const results = { primary: null, backup: null }
    const settled = { primary: false, backup: false }
    let settledCount = 0
    let done = false
    const finish = (outcome) => {
      if (done) return
      done = true
      resolve(outcome)
    }
    const consider = (key, res) => {
      if (done) return
      settled[key] = true
      results[key] = res
      if (res.ok && res.ac.length) {
        // 只中止尚未完成的另一请求;已完成的失败(如快速 403)无需再 abort
        if (key === 'primary') {
          if (!settled.backup) backupReq.abort()
        } else if (!settled.primary) {
          primaryReq.abort()
        }
        finish({ kind: 'success', result: { ac: res.ac, source: res.source } })
        return
      }
      settledCount++
      if (settledCount < 2) return
      const p = results.primary
      const b = results.backup
      if (p?.ok) {
        finish({ kind: 'success', result: { ac: p.ac, source: p.source } })
        return
      }
      if (b?.ok) {
        finish({ kind: 'success', result: { ac: b.ac, source: b.source } })
        return
      }
      // 并行失败时按主源、备源的固定顺序收集原因,与谁先失败无关
      const errors = []
      if (p && !p.cancelled) errors.push(p.error)
      if (b && !b.cancelled) errors.push(b.error)
      finish({ kind: 'failure', errors })
    }
    primaryReq.promise.then((res) => consider('primary', res))
    backupReq.promise.then((res) => consider('backup', res))
  })
}

async function handleFlights(url, env, ctx) {
  const lat = GRID(parseFloat(url.searchParams.get('lat') || '31'))
  const lon = GRID(parseFloat(url.searchParams.get('lon') || '121'))
  const dist = Math.min(250, parseInt(url.searchParams.get('dist') || '250', 10) || 250)
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
    return json({ error: 'bad coords' }, 400)
  }

  const primary = `https://api.adsb.lol/v2/point/${lat}/${lon}/${dist}`
  const backup = `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${dist}`
  const cache = caches.default
  const cacheKey = cacheKeyFor(primary)
  const hit = await cache.match(cacheKey)
  if (hit) {
    // A-01:缓存年龄必须由 Worker 服务端时钟计算,不能依赖前端本地时钟
    let storedAt = Number(hit.headers.get('X-Stored-At'))
    let cachedText = null
    try {
      cachedText = await hit.clone().text()
      if (!Number.isFinite(storedAt) || storedAt <= 0) {
        // 旧缓存副本没有 X-Stored-At:回退解析响应体 JSON 里的 now
        storedAt = Number(JSON.parse(cachedText)?.now)
      }
    } catch {
      if (!Number.isFinite(storedAt) || storedAt <= 0) storedAt = NaN
    }
    const cacheAgeS = Number.isFinite(storedAt) && storedAt > 0
      ? Math.max(0, Math.round((Date.now() - storedAt) / 1000))
      : 0
    let outBody = cachedText ?? hit.body
    let sanitizedSource = null
    // 旧版本可能已缓存非法元素:命中时防御性过滤响应体;不重新缓存以免延长旧副本 TTL
    if (cachedText != null) {
      try {
        const data = JSON.parse(cachedText)
        if (data && typeof data === 'object' && Array.isArray(data.ac)) {
          const filtered = data.ac.filter(isValidFlightAircraft)
          if (filtered.length !== data.ac.length) {
            const src = filtered.length
              ? (typeof data.source === 'string' && data.source ? data.source : 'none')
              : 'none'
            outBody = JSON.stringify({ ...data, ac: filtered, source: src })
            sanitizedSource = src
          }
        }
      } catch { /* 非 JSON 缓存原样返回 */ }
    }
    const out = new Response(outBody, hit)
    out.headers.set('X-Cache', 'HIT')
    out.headers.set('X-Cache-Age', String(cacheAgeS))
    out.headers.set('Cache-Control', 'public, max-age=30') // 边缘 180s,浏览器只缓存 30s
    if (sanitizedSource != null) out.headers.set('X-Source', sanitizedSource)
    Object.entries(CORS).forEach(([k, v]) => out.headers.set(k, v))
    return out
  }

  let result = null
  const errs = []
  const first = await startFlightRequest(primary, 'adsb.lol').promise
  if (first.ok && first.ac.length) {
    // 主源成功且非空:直接返回,不请求备源
    result = { ac: first.ac, source: first.source }
  } else if (first.ok) {
    // 主源成功但空数组:沿用现有逻辑请求一次备源;备源空/失败则保留主源空结果 200
    const fb = await startFlightRequest(backup, 'adsb.fi').promise
    if (fb.ok && fb.ac.length) result = { ac: fb.ac, source: fb.source }
    else result = { ac: [], source: null }
  } else {
    errs.push(first.error)
    if (first.retryable) {
      // 主源超时/网络/5xx:第二个 9s 窗口并行发起主源重试 + 备源
      const race = await fetchFlightsParallel(primary, backup)
      if (race.kind === 'success') result = race.result
      else errs.push(...race.errors)
    } else {
      // HTTP 4xx(403/429)/坏响应:不重试主源,备源仍尝试一次
      const fb = await startFlightRequest(backup, 'adsb.fi').promise
      if (fb.ok) result = { ac: fb.ac, source: fb.source }
      else errs.push(fb.error)
    }
  }

  if (!result) {
    // 把两个源各自的失败原因都带上,方便判断是限流还是封禁
    return json({ error: errs.join(' / ') || 'all sources failed' }, 502, { 'Cache-Control': 'no-store' })
  }

  const now = Date.now()
  ctx.waitUntil(recordTrails(env, `${lat},${lon}`, result.ac, now))
  // 空结果只短缓存,避免把偶发上游抖动放大成 2 分钟空白
  const body = JSON.stringify({ ac: result.ac, source: result.source || 'none', now })
  const res = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=30',
      'X-Content-Type-Options': 'nosniff',
      ...CORS,
      'X-Cache': 'MISS',
      'X-Cache-Age': '0',
      'X-Source': result.source || 'none',
    },
  })
  // Cache API 的 TTL 由存储副本的 Cache-Control 决定,单独放宽到 180s
  // (adsb.lol 免费配额 500 次/天/出口 IP;180s 单网格 ≈ 480 次/天,留出余量)
  const edgeTtl = result.ac.length ? 180 : 30
  // 缓存副本必须带上 X-Source:命中缓存时前端靠它显示真实来源,否则会把 adsb.fi 的数据标成 adsb.lol
  const cached = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${edgeTtl}`,
      'X-Source': result.source || 'none',
      'X-Stored-At': String(now),
    },
  })
  ctx.waitUntil(cache.put(cacheKey, cached))
  return res
}

const AIS_ORIGIN_OK = (origin) =>
  !origin || /^https:\/\/([a-z0-9-]+\.)?guofeng\.me$/.test(origin) ||
  /^https:\/\/([a-z0-9-]+\.)?geopulse\.pages\.dev$/.test(origin) ||
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)

const AIS_ERROR_CATEGORY_SET = new Set(AIS_ERROR_CATEGORIES)
const AIS_DATA_KIND_SET = new Set(AIS_DATA_KINDS)
const safeInt = (v, max = Number.MAX_SAFE_INTEGER) =>
  (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0)

// /ais/status 的显式白名单(A-09):即使 DO 未来多返回字段,
// 公开响应也只会包含这些稳定字段;lastError 只含类别+时间戳,原始报文永不外泄。
export function sanitizeAisStatus(raw, keyConfigured = false) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const err = r.lastError
  const lastError = err && typeof err === 'object'
    && AIS_ERROR_CATEGORY_SET.has(err.category) && Number.isFinite(err.at)
    ? { category: err.category, at: Math.floor(err.at) }
    : null
  return {
    keyConfigured: Boolean(keyConfigured || r.keyConfigured),
    clients: safeInt(r.clients, 1000),
    connecting: Boolean(r.connecting),
    retry: safeInt(r.retry, 100),
    reconnectInMs: safeInt(r.reconnectInMs, 24 * 3600e3),
    upstream: Number.isFinite(r.upstream) && r.upstream >= 0 && r.upstream <= 3 ? r.upstream : null,
    subscribed: Boolean(r.subscribed),
    msgEvents: safeInt(r.msgEvents),
    validMessages: safeInt(r.validMessages),
    errorFrames: safeInt(r.errorFrames),
    invalidFrames: safeInt(r.invalidFrames),
    decodeErrors: safeInt(r.decodeErrors),
    consecutiveErrors: safeInt(r.consecutiveErrors, 1000),
    firstType: AIS_DATA_KIND_SET.has(r.firstType) ? r.firstType : null,
    lastError,
    lastMessageAt: Number.isFinite(r.lastMessageAt) ? r.lastMessageAt : null,
  }
}

export { AISHub, AIS_OPEN_TIMEOUT_MS } from './AISHub.js'
export { TrailHub } from './TrailHub.js'

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS })
    const url = new URL(request.url)
    const p = url.pathname

    if (p === '/flights') return handleFlights(url, env, ctx)

    if (p === '/trail') {
      const icao = (url.searchParams.get('icao24') || '').toLowerCase()
      if (!/^~?[0-9a-f]{6}$/.test(icao)) return json({ error: 'bad icao24' }, 400)
      const lat = GRID(parseFloat(url.searchParams.get('lat') || '31'))
      const lon = GRID(parseFloat(url.searchParams.get('lon') || '121'))
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
        return json({ error: 'bad coords' }, 400)
      }
      const blob = await env.TRAILS.get(`trail:${lat},${lon}`, 'json')
      return json({ icao24: icao, path: blob?.planes?.[icao] || [], updated: blob?.updated || null })
    }

    if (p === '/route') {
      const cs = (url.searchParams.get('callsign') || '').trim().toUpperCase()
      if (!/^[A-Z0-9]{3,8}$/.test(cs)) return json({ error: 'bad callsign' }, 400)
      return cachedProxy(`https://api.adsbdb.com/v0/callsign/${cs}`, 86400, ctx)
    }

    if (p === '/photo') {
      const hex = (url.searchParams.get('hex') || '').toLowerCase()
      if (!/^~?[0-9a-f]{6}$/.test(hex)) return json({ error: 'bad hex' }, 400)
      return cachedProxy(`https://api.planespotters.net/pub/photos/hex/${hex}`, 86400, ctx)
    }

    if (p === '/typhoon/list') {
      const q = parseInt(url.searchParams.get('year') || '', 10)
      const year = Number.isFinite(q) && q >= 2000 && q <= 2100 ? q : new Date().getUTCFullYear()
      return cachedProxy(
        `https://data.istrongcloud.com/v2/data/complex/${year}.json`,
        300,
        ctx,
        {
          fallbackUrl: `https://data.istrongcloud.com/v2/data/complex/${year - 1}.json`,
          minBytes: 100,
          // 当年文件合法空数组 [] 是"无活跃台风"的正常状态,不能因 <100 字节回退上一年
          allowEmptyArray: true,
          // 主源 9s + 上一年回退 9s = 18s;前端台风列表超时必须 ≥ 这个预算(A-11)
          plan: UPSTREAM['/typhoon/list'],
        }
      )
    }

    if (p === '/typhoon/detail') {
      const id = url.searchParams.get('id') || ''
      if (!/^[A-Za-z0-9_-]{1,20}$/.test(id)) return json({ error: 'bad id' }, 400)
      return cachedProxy(`https://data.istrongcloud.com/v2/data/complex/${id}.json`, 300, ctx, {
        minBytes: 100,
        plan: UPSTREAM['/typhoon/detail'],
      })
    }

    // 卫星 TLE/档案:CelesTrak 对浏览器 Origin 请求返回 403,必须服务端代理。
    // CelesTrak gp.php 对 Cloudflare 出口 IP 长期返回 522(实测 2026-12-13,连极小的
    // stations 分组也一样,与体积/超时无关),因此 active 组额外挂一个站点构建快照兜底源:
    // 它随静态站分发、格式一致、记录数完整,失败时仍会走 stale 副本 / 502 + 原因码。
    if (p === '/tle') {
      const group = url.searchParams.get('group') || 'active'
      if (!/^[a-z0-9-]{2,30}$/.test(group)) return json({ error: 'bad group' }, 400)
      const sources = [{
        name: 'celestrak',
        url: `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=tle`,
        contentType: TLE_CONTENT_TYPE,
        minBytes: TLE_MIN_BYTES,
        minRecords: group === 'active' ? TLE_ACTIVE_MIN_RECORDS : 0,
      }]
      if (group === 'active') {
        sources.push({
          name: 'snapshot',
          url: `${snapshotOrigin(env)}/data/active.tle`,
          contentType: TLE_CONTENT_TYPE,
          minBytes: TLE_MIN_BYTES,
          minRecords: TLE_ACTIVE_MIN_RECORDS,
          asStale: true,
          plan: TLE_FALLBACK_PLAN,
        })
      }
      return cachedProxy(
        `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=tle`,
        7200, // 内部边缘 TTL 2h,与 CelesTrak 数据更新周期一致
        ctx,
        {
          contentType: TLE_CONTENT_TYPE,
          minBytes: TLE_MIN_BYTES,
          plan: UPSTREAM['/tle'],
          sources,
          // 浏览器侧不缓存(no-cache):手动 ⟳/普通刷新都会回源校验,
          // 但边缘 caches.default 仍按 7200s 命中(A-07)
          browserCacheControl: 'no-cache',
        }
      )
    }

    // 卫星档案:CelesTrak satcat.csv 同样常被数据中心 IP 拒绝/超时。
    // 降级链与 /tle 一致:主源 → 站点构建快照(只写 stale 副本,显式 STALE)
    // → 边缘 stale 副本 → 502 + 原因码;绝不用旧副本冒充新鲜回源(A-34)。
    if (p === '/satcat') {
      const satcatUrl = 'https://celestrak.org/pub/satcat.csv'
      const satcatSources = [{
        name: 'celestrak',
        url: satcatUrl,
        contentType: SATCAT_CONTENT_TYPE,
        minBytes: SATCAT_MIN_BYTES,
      }, {
        name: 'snapshot',
        url: `${snapshotOrigin(env)}/data/satcat.csv`,
        contentType: SATCAT_CONTENT_TYPE,
        minBytes: SATCAT_MIN_BYTES,
        asStale: true,
        plan: SATCAT_FALLBACK_PLAN,
      }]
      return cachedProxy('https://celestrak.org/pub/satcat.csv', 86400, ctx, {
        contentType: SATCAT_CONTENT_TYPE,
        minBytes: SATCAT_MIN_BYTES,
        plan: UPSTREAM['/satcat'],
        sources: satcatSources,
      })
    }

    // 运维诊断:AIS 上游连接状态(仅稳定类别/计数,不含 Key、原始错误、订阅报文)
    if (p === '/ais/status') {
      if (!env.AIS_HUB || typeof env.AIS_HUB.idFromName !== 'function') {
        return json({ error: 'AIS status unavailable', code: 'AIS_HUB_UNBOUND' }, 503, { 'Cache-Control': 'no-store' })
      }
      try {
        const id = env.AIS_HUB.idFromName('global-v5')
        const res = await env.AIS_HUB.get(id).fetch(new Request('https://ais.internal/status'))
        if (!res.ok) {
          return json({ error: 'AIS status unavailable', code: 'AIS_STATUS_UNAVAILABLE' }, 502, { 'Cache-Control': 'no-store' })
        }
        const raw = await res.json().catch(() => null)
        return json(sanitizeAisStatus(raw, Boolean(env.AIS_API_KEY)), 200, { 'Cache-Control': 'no-store' })
      } catch {
        return json({ error: 'AIS status unavailable', code: 'AIS_STATUS_UNAVAILABLE' }, 502, { 'Cache-Control': 'no-store' })
      }
    }

    // AIS 实时流代理:Durable Object 单例共享一条 aisstream 连接(免费账号仅 1 并发)
    // key 存 Worker secret(AIS_API_KEY),客户端零配置
    if (p === '/ais') {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expect websocket' }, 426)
      if (!AIS_ORIGIN_OK(request.headers.get('Origin'))) return json({ error: 'origin not allowed' }, 403)
      if (!env.AIS_API_KEY) return json({ error: 'AIS_API_KEY not set' }, 500)
      if (!env.AIS_HUB || typeof env.AIS_HUB.idFromName !== 'function') {
        return json({ error: 'AIS_HUB not configured' }, 503)
      }
      const id = env.AIS_HUB.idFromName('global-v5')
      return env.AIS_HUB.get(id).fetch(request)
    }

    return json(
      { service: 'geopulse-api', endpoints: ['/flights', '/trail', '/route', '/photo', '/typhoon/list', '/typhoon/detail', '/tle', '/satcat', '/ais', '/ais/status'] },
      p === '/' ? 200 : 404
    )
  },
}
