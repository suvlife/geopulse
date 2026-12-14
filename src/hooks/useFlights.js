import { useCallback, useEffect, useRef, useState } from 'react'
import { FRONTEND_TIMEOUTS } from './timeouts.js'
import { readWorkerHeaders } from '../utils/responseHeaders.js'

// 航班位置统一走 Worker:主源 adsb.lol、备源 adsb.fi(均由 Worker 合并/缓存)
// 浏览器直连 airplanes.live 已对非 feeder IP 返回 403,不再使用
const API = 'https://geopulse-api.guofeng.me'
const POLL_MS = 60000 // Worker 边缘缓存 180s;前端 60s 轮询,兼顾时效与 adsb.lol 500 次/天配额

const EMERG_SQUAWK = new Map([['7500', 'unlawful'], ['7600', 'radio'], ['7700', 'general']])
const REAL_EMERG = new Set(['general', 'unlawful', 'downed', 'nordo'])

// 只接受 string / 有限 number 原始值再转文本:拒绝对象、数组、布尔等异常值,
// 避免 {toString:null} 抛错或 [7700]/true 被 String 隐式转换误判。
function primitiveText(v) {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

export function emergencyOf(a) {
  if (!a || typeof a !== 'object') return null
  const sq = primitiveText(a.squawk)
  const emerg = EMERG_SQUAWK.get(sq)
  if (emerg) return emerg
  // lifeguard / minfuel 是状态提示,不算紧急情况
  return typeof a.emergency === 'string' && REAL_EMERG.has(a.emergency) ? a.emergency : null
}

function coordOf(lon, lat) {
  const x = finiteNumber(lon), y = finiteNumber(lat)
  return x != null && y != null && Math.abs(y) <= 90 ? [x, y] : null
}

// 来源标签:Worker 用 X-Source 响应头(缓存副本同样带)标明这一份数据真实来自哪个上游;
// 两源都只返回空结果时上游给的是 none,不能当成来源名显示,此时返回 null 由面板回退到通用标签。
export function sourceLabel(header, bodySource) {
  const headerText = typeof header === 'string' ? header.trim() : ''
  const bodyText = typeof bodySource === 'string' ? bodySource.trim() : ''
  const raw = headerText || bodyText
  return raw && raw !== 'none' ? raw : null
}

// A-01 / RED-01:统一计算航班时间口径。
// - fetchedAt: 服务端抓取时刻(data.now)优先;缺失/非法才回退本机时钟。
//   本机时钟可能比真实时间慢(serverNow > localNow),绝不能钳到 localNow。
// - cacheAgeMs: Worker 的 X-Cache-Age(秒→毫秒)是缓存停留的唯一可信来源;
//   头缺失/非法时才回退到 localNow - fetchedAt(不产生负年龄)。
export function resolveFlightTiming(dataNow, localNow, headerCacheAgeMs = null) {
  const toFinite = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      return Number.isFinite(n) ? n : NaN
    }
    return NaN
  }
  const serverNow = toFinite(dataNow)
  const localNum = toFinite(localNow)
  const local = Number.isFinite(localNum) ? localNum : 0
  const fetchedAt = Number.isFinite(serverNow) ? serverNow : local
  const headerNum = toFinite(headerCacheAgeMs)
  const headerAge = Number.isFinite(headerNum) ? Math.max(0, headerNum) : null
  const cacheAgeMs = headerAge != null ? headerAge : Math.max(0, local - fetchedAt)
  return { fetchedAt, cacheAgeMs }
}

// adsb.lol / adsb.fi 均为 readsb 格式。
// cacheAgeMs:Worker 边缘缓存 HIT 时,响应体里的 data.now 是服务端抓取时刻,
// 本地 Date.now() 可能已过去 180s;位置年龄必须把这段缓存停留算进去(A-01)。
export function normalize(d, fetchedAt, cacheAgeMs = 0) {
  const rawCacheMs = finiteNumber(cacheAgeMs)
  const cachedS = rawCacheMs != null ? Math.max(0, rawCacheMs) / 1000 : 0
  const baseTime = finiteNumber(fetchedAt) ?? 0
  return (Array.isArray(d?.ac) ? d.ac : [])
    // 防御 Worker 旧缓存/异常代理中的 null、非对象、数组或越界元素,避免 normalize 抛错
    .filter((a) => {
      if (!a || typeof a !== 'object' || Array.isArray(a)) return false
      const lat = finiteNumber(a.lat)
      const lon = finiteNumber(a.lon)
      return lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    })
    .map((a) => {
      const lat = finiteNumber(a.lat)
      const lon = finiteNumber(a.lon)
      const onGround = a.alt_baro === 'ground'
      const altNum = finiteNumber(a.alt_baro)
      const altFt = onGround ? null : altNum
      const gs = finiteNumber(a.gs)
      const baroRate = finiteNumber(a.baro_rate)
      const dst = finiteNumber(a.dst)
      const track = finiteNumber(a.track)
        ?? finiteNumber(a.true_heading)
        ?? finiteNumber(a.calc_track)
        ?? null
      // seen_pos:距上一次位置更新的秒数,比“抓取时刻”更真实
      const seenPos = finiteNumber(a.seen_pos)
      const ageS = seenPos != null ? Math.max(0, seenPos) : 0
      // 保留精确值用于 180s 过滤(四舍五入会把 180.4s 的旧位置放进来)
      const effectiveAgeS = ageS + cachedS
      return {
        hex: typeof a.hex === 'string' ? a.hex : '',
        callsign: (typeof a.flight === 'string' ? a.flight : '').trim()
          || (typeof a.r === 'string' ? a.r : '').trim()
          || (typeof a.hex === 'string' ? a.hex.toUpperCase() : ''),
        reg: (typeof a.r === 'string' ? a.r : '').trim(),
        type: (typeof a.t === 'string' ? a.t : '').trim(),
        coord: [lon, lat],
        onGround,
        altM: !onGround && altFt != null ? Math.round(altFt * 0.3048) : null,
        altFt,
        speedKmh: gs != null ? Math.round(gs * 1.852) : null,
        track,
        vrateMs: baroRate != null ? +(baroRate * 0.00508).toFixed(1) : null,
        squawk: primitiveText(a.squawk),
        emergency: emergencyOf(a),
        distKm: dst != null ? Math.round(dst * 1.852) : null,
        // 时间戳与位置年龄使用同一口径(服务端抓取时刻 + 缓存停留),详情/轨迹不会互相矛盾
        time: baseTime - ageS * 1000,
        posAgeS: effectiveAgeS,
      }
    })
    .filter((f) => f.posAgeS <= 180) // 超过 3 分钟未更新的位置不再展示
}

function signalWithTimeout(ctrl, ms) {
  return AbortSignal.any
    ? AbortSignal.any([ctrl.signal, AbortSignal.timeout(ms)])
    : ctrl.signal
}

export function useFlights(center, enabled) {
  const [state, setState] = useState({
    flights: [], loading: false, error: null, updatedAt: null, source: null,
    cache: null, stale: false, staleAgeMs: null, trailsVersion: 0,
  })
  const trailsRef = useRef(new Map()) // hex → [{coord, altM, time}]
  const centerRef = useRef(center)
  centerRef.current = center
  const seqRef = useRef(0)
  const ctrlRef = useRef(null)
  const infoTokenRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    const [lon, lat] = centerRef.current
    try {
      const r = await fetch(`${API}/flights?lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}&dist=250`, {
        signal: signalWithTimeout(ctrl, FRONTEND_TIMEOUTS.flights),
      })
      if (seq !== seqRef.current) return
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const data = await r.json()
      if (seq !== seqRef.current) return
      if (data?.error) throw new Error(data.error)

      // 先读响应头:X-Cache-Age 是 Worker 服务端时钟算出的缓存停留秒数,
      // 本机时钟偏慢时仍能准确丢弃过期位置(RED-01 / A-01)。
      const signals = readWorkerHeaders(r.headers)
      const localNow = Date.now()
      const { fetchedAt, cacheAgeMs } = resolveFlightTiming(data?.now, localNow, signals.cacheAgeMs)
      const flights = normalize(data, fetchedAt, cacheAgeMs)
      const source = sourceLabel(signals.source, data?.source)

      // 轨迹累积:每次轮询追加新位置,选中的飞机即可画出历史航路
      const trails = trailsRef.current
      const seen = new Set()
      for (const f of flights) {
        seen.add(f.hex)
        const arr = trails.get(f.hex) || []
        const last = arr[arr.length - 1]
        if (!last || last.coord[0] !== f.coord[0] || last.coord[1] !== f.coord[1]) {
          arr.push({ coord: f.coord, altM: f.altM, time: f.time })
          if (arr.length > 150) arr.splice(0, arr.length - 150)
          trails.set(f.hex, arr)
        }
      }
      for (const [hex, arr] of trails) {
        if (!seen.has(hex) && fetchedAt - arr[arr.length - 1].time > 600000) trails.delete(hex)
      }
      setState((s) => ({
        flights,
        loading: false,
        error: null,
        updatedAt: fetchedAt,
        source,
        // Worker 响应头契约:X-Cache / X-Stale / X-Stale-Age
        // (/flights 不产生 Retry-After,不读取/保存假的重试等待信号)
        cache: signals.cache,
        stale: signals.stale,
        staleAgeMs: signals.staleAgeMs,
        trailsVersion: s.trailsVersion + 1,
      }))
    } catch (e) {
      if (seq !== seqRef.current || e.name === 'AbortError') return
      // 失败保留上一份航班,避免地图瞬间清空
      setState((s) => ({ ...s, loading: false, error: e.message }))
    }
  }, [])

  // 选中飞机时拉取服务端 KV 历史轨迹,与本地累积合并(服务端点更早,补齐选中前的航路)
  // KV 按“查询中心网格”存储,所以这里也用地视图中心(而不是飞机自身坐标)
  const loadServerTrail = useCallback(async (hex) => {
    try {
      const [lon, lat] = centerRef.current
      const r = await fetch(`${API}/trail?icao24=${hex}&lat=${(+lat).toFixed(2)}&lon=${(+lon).toFixed(2)}`, {
        signal: AbortSignal.timeout(10000),
      })
      if (!r.ok) return
      const d = await r.json()
      const pts = (d.path || []).map(([t, lo, la, alt]) => ({ coord: [lo, la], altM: alt ?? null, time: t * 1000 }))
      if (!pts.length) return
      const merged = [...pts, ...(trailsRef.current.get(hex) || [])]
        .sort((a, b) => a.time - b.time)
        .filter((p, i, xs) => i === 0 || p.time !== xs[i - 1].time)
      trailsRef.current.set(hex, merged.slice(-200))
      setState((s) => ({ ...s, trailsVersion: s.trailsVersion + 1 }))
    } catch { /* 服务端暂无该区域轨迹时静默 */ }
  }, [])

  useEffect(() => {
    if (!enabled) return
    setState((s) => ({ ...s, loading: !s.flights.length }))
    load()
    const t = setInterval(() => {
      if (!document.hidden) load()
    }, POLL_MS)
    const onVisible = () => { if (!document.hidden) load() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
      ctrlRef.current?.abort()
    }
    // centerKey 变化(0.5° 网格)时立即重拉,与 Worker 缓存粒度一致
  }, [enabled, load, Math.round(center[0] * 2) / 2, Math.round(center[1] * 2) / 2])

  // 选中飞机 → 航线信息(航司/起降机场,adsbdb 直连优先 Worker 兜底)+ 照片(必须走 Worker)
  const loadFlightInfo = useCallback(async (hex, callsign) => {
    const token = ++infoTokenRef.current // 连点 A→B 时,丢弃 A 的迟到响应
    const cs = (callsign || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const out = { route: null, photo: null }
    const jobs = []
    if (/^[A-Z0-9]{3,8}$/.test(cs)) {
      jobs.push(
        (async () => {
          try {
            let d
            try {
              const r = await fetch(`https://api.adsbdb.com/v0/callsign/${cs}`, { signal: AbortSignal.timeout(9000) })
              if (!r.ok) throw new Error(`${r.status}`)
              d = await r.json()
            } catch {
              const r = await fetch(`${API}/route?callsign=${cs}`, { signal: AbortSignal.timeout(9000) })
              if (!r.ok) return
              d = await r.json()
            }
            const fr = d?.response?.flightroute
            if (!fr) return
            const airport = (a) => a ? {
              name: a.name, iata: a.iata_code, icao: a.icao_code,
              city: a.municipality, country: a.country_name,
              coord: coordOf(a.longitude, a.latitude),
            } : null
            out.route = {
              airline: fr.airline?.name || null,
              airlineCountry: fr.airline?.country || null,
              airlineIata: fr.airline?.iata || null,
              origin: airport(fr.origin),
              destination: airport(fr.destination),
            }
          } catch { /* 包机/军机等查不到航线,静默 */ }
        })()
      )
    }
    jobs.push(
      (async () => {
        try {
          const r = await fetch(`${API}/photo?hex=${hex}`, { signal: AbortSignal.timeout(9000) })
          if (!r.ok) return
          const d = await r.json()
          const p = (d.photos || [])[0]
          if (p) {
            out.photo = {
              src: p.thumbnail_large?.src || p.thumbnail?.src || null,
              link: p.link || null,
              photographer: p.photographer || null,
            }
          }
        } catch { /* 无照片静默 */ }
      })()
    )
    await Promise.all(jobs)
    return token === infoTokenRef.current ? out : null
  }, [])

  return { ...state, trails: trailsRef.current, refresh: load, loadServerTrail, loadFlightInfo }
}
