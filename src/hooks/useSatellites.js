import { useEffect, useRef, useState, useCallback } from 'react'
import { twoline2satrec, propagate, gstime, eciToGeodetic, degreesLat, degreesLong } from 'satellite.js'
import { TLE_POLICY, tleEpochMs, summarizeEpochs, isSevereFuture } from './tleStats.js'
import { createTleLoader, shouldPoll, createLoadTracker } from './tleLoader.js'
import { createTleRunFlow } from './tleRunFlow.js'
import { isRetryDeferred, retryAfterUntil } from './timeouts.js'
import { readWorkerHeaders } from '../utils/responseHeaders.js'
import { unwrapLongitude } from '../utils/geo.js'

// 兼容既有导出(tests/satellites.test.js 依赖)
export { tleEpochMs }

// 快照方案:构建时 scripts/fetch-tle.mjs 拉取到 /data/,随静态站分发(零 CORS 零限流)
// CelesTrak gp.php 对浏览器高频 Origin 请求 403、对 CF 出口 IP 超时,不可直连
const FULL_URLS = {
  local: '/data/active.tle',
  worker: 'https://geopulse-api.guofeng.me/tle?group=active',
  meta: '/data/tle-meta.json',
}
const SATCAT_URLS = ['/data/satcat.csv', 'https://geopulse-api.guofeng.me/satcat']

const PROP_INTERVAL = 1000 // 全量 SGP4 每秒一次,帧间线性插值
const PANEL_INTERVAL = 2000
const POLL_CHECK_MS = 5 * 60e3 // 每 5 分钟检查一次是否该刷新(是否到点由 shouldPoll 判定)
const TLE_REFRESH = TLE_POLICY.REFRESH_MS
const TLE_WARN_MS = TLE_POLICY.WARN_MS // 超过 24h 标记“非实时”
const TLE_EXPIRE_MS = TLE_POLICY.EXPIRE_MS // 超过 7 天视为过期
const MIN_RECORDS = 1000

// Worker 刷新失败的退避状态跨页面持久化:否则每次进页面都会对着已死的上游再打一次 40s 的 502。
// 只存 { at, fails } 两个数字;读写全部兜异常(隐私模式 / 配额耗尽时退回内存态)。
const BACKOFF_KEY = 'geopulse:tle-worker-backoff'
const backoffStorage = {
  get() {
    try { return globalThis.localStorage?.getItem(BACKOFF_KEY) ?? null } catch { return null }
  },
  set(value) {
    try {
      if (value && value.fails > 0) globalThis.localStorage?.setItem(BACKOFF_KEY, JSON.stringify(value))
      else globalThis.localStorage?.removeItem(BACKOFF_KEY)
    } catch { /* 存不进去不影响本轮加载 */ }
  },
}

// 按名称归类(CelesTrak 命名规则)
const NAME_RULES = [
  ['starlink', /^STARLINK/i],
  ['oneweb', /^ONEWEB/i],
  ['stations', /^(ISS|CSS|TIANGONG|TIANHE|WENTIAN|MENGTIAN|AXIOM)/i],
  ['gps', /^(NAVSTAR|GPS BI|USA-\d)/i],
  ['beidou', /^(BEIDOU|BDS)/i],
  ['glonass', /GLONASS|COSMOS \d+ \(GLONASS/i],
  ['galileo', /^(GSAT|GALILEO)/i],
  ['iridium', /^IRIDIUM/i],
  ['weather', /^(NOAA|GOES|METOP|METEOR|HIMAWARI|FENGYUN|FY-|DMSP|GMS|MTSAT|INSAT|KALPANA|GEONETCAST|SUOMI|JPSS|EWS-G|ELEKTRO|GEO-KOMPSAT|METEOSAT|TERRA|AQUA)/i],
]

function classify(name) {
  for (const [group, re] of NAME_RULES) {
    if (re.test(name)) return group
  }
  return 'others'
}

// 解析 3LE。返回 recs/epochMax(向后兼容)+ 稳健统计量 + 被隔离的严重未来记录。
// 严重未来纪元(>now+24h)记录不得进入 recs:它们既会污染"最新纪元"判断,
// 也会让过期数周的快照在 UI 上显示成"刚刚更新"。
export function parseTLE(text, { now = Date.now(), policy = TLE_POLICY } = {}) {
  const lines = text.split('\n')
  const recs = []
  const dropped = []
  const epochs = []
  let epochMax = 0
  for (let i = 0; i < lines.length; i++) {
    const l1 = lines[i].trim()
    if (!l1.startsWith('1 ')) continue
    const l2 = (lines[i + 1] || '').trim()
    if (!l2.startsWith('2 ')) continue
    const prev = (lines[i - 1] || '').trim()
    // 名称行:非空且本身不是 TLE 行(2LE 格式没有名称行,直接跳过)
    if (!prev || prev.startsWith('1 ') || prev.startsWith('2 ')) continue
    if (l1.length < 69 || l2.length < 69) continue // 截断的 TLE 直接跳过
    const ep = tleEpochMs(l1)
    if (!Number.isFinite(ep)) continue
    if (isSevereFuture(ep, now, policy)) {
      dropped.push({
        name: prev,
        norad: String(Number(l1.slice(2, 7))),
        epochMs: ep,
        aheadMs: ep - now,
      })
      continue
    }
    try {
      const satrec = twoline2satrec(l1, l2)
      // satellite.js 对坏数据不抛异常,而是把错误码放在 satrec.error
      if (!satrec || satrec.error) continue
      epochs.push(ep)
      if (ep > epochMax) epochMax = ep
      recs.push({ name: prev, satrec })
    } catch { /* 坏行跳过 */ }
  }
  const summary = summarizeEpochs(epochs)
  return {
    recs,
    epochMax, // 兼容:保留记录中的最新纪元(已剔除严重未来记录)
    epochMedian: summary.medianMs,
    epochP99: summary.p99Ms,
    epochRef: summary.p99Ms, // 稳健参考纪元:新鲜度/UI 时效一律用它
    summary,
    dropped,
    droppedCount: dropped.length,
    clockSkewMs: summary.count ? summary.medianMs - now : 0,
  }
}

export function parseSatcat(text) {
  const lines = text.split('\n')
  const map = new Map()
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l) continue
    const c = l.split(',')
    const norad = c[2]?.trim()
    if (!norad || !/^\d+$/.test(norad)) continue
    // 去掉前导零(TLE 里是 00900,SATCAT 是 900),否则 13 颗卫星查不到档案
    map.set(String(Number(norad)), {
      name: c[0], type: c[3], status: c[4], owner: c[5], launch: c[6],
      period: parseFloat(c[9]) || null,
      inclination: parseFloat(c[10]) || null,
      apogee: parseFloat(c[11]) || null,
      perigee: parseFloat(c[12]) || null,
    })
  }
  return map
}

// 带超时 + 外部取消信号的文本抓取
async function fetchText(url, { timeoutMs = 60000, signal, cache = null } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const sig = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal || timeout)
  // cache:'no-store' 只由强制刷新传入(A-07):浏览器不得用本地 HTTP 缓存吞掉 ⟳
  const r = await fetch(url, cache ? { signal: sig, cache } : { signal: sig })
  if (!r.ok) {
    // Worker 用 JSON body 的 code 区分失败原因(UPSTREAM_TIMEOUT / UPSTREAM_DEDUP / ...),
    // 前端据此映射稳定原因码,而不是一律当成"worker-failed"
    let code = null
    try { code = (await r.clone().json())?.code ?? null } catch { /* 非 JSON 错误页 */ }
    const err = new Error(`${r.status}`)
    err.status = r.status
    err.code = code
    // Retry-After 统一解析为秒数:X-Stale-Age 等头的口径也由同一模块保证
    err.retryAfterS = readWorkerHeaders(r.headers).retryAfterS
    throw err
  }
  return { text: await r.text(), status: r.status, headers: r.headers }
}

async function fetchFirstText(urls, signal, timeoutMs = TLE_POLICY.SATCAT_TIMEOUT_MS) {
  let lastErr
  let retryAfterS = null
  for (const u of urls) {
    try {
      const r = await fetchText(u, { timeoutMs, signal })
      return r.text
    } catch (e) {
      if (Number.isFinite(Number(e?.retryAfterS)) && Number(e.retryAfterS) > 0) {
        retryAfterS = Math.max(retryAfterS ?? 0, Number(e.retryAfterS))
      }
      lastErr = e
    }
  }
  const err = lastErr || new Error('all sources failed')
  if (retryAfterS != null) {
    const own = Number(err?.retryAfterS)
    err.retryAfterS = Number.isFinite(own) && own > 0
      ? Math.max(own, retryAfterS) : retryAfterS
  }
  throw err
}

export function useSatellites(enabled) {
  const [satellites, setSatellites] = useState([])
  const [satinfo, setSatinfo] = useState(null)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState(null)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [tleAge, setTleAge] = useState(null)
  // 新增:数据可靠性契约(交互层按 refreshing/stale/degraded/clockSkewMs 消费)
  const [refreshing, setRefreshing] = useState(false)
  const [stale, setStale] = useState(false)
  const [degraded, setDegraded] = useState(false)
  const [clockSkewMs, setClockSkewMs] = useState(0)
  const [tleStatus, setTleStatus] = useState('idle')
  const [tleSource, setTleSource] = useState(null)
  const [tleDegradedReasons, setTleDegradedReasons] = useState([])
  const [tleSourceNotes, setTleSourceNotes] = useState([])
  const [tleMeta, setTleMeta] = useState(null)
  const [tleDropped, setTleDropped] = useState([])
  const [tleRefreshError, setTleRefreshError] = useState(null)
  const [tleWorkerCache, setTleWorkerCache] = useState(null)
  const [tleWorkerStaleAgeMs, setTleWorkerStaleAgeMs] = useState(null)
  const [tleRetryAfterS, setTleRetryAfterS] = useState(null)
  // SATCAT 档案加载失败与 Retry-After:失败时详情区展示原因+等待,不静默
  const [satcatError, setSatcatError] = useState(null)
  const [satcatRetryAfterS, setSatcatRetryAfterS] = useState(null)
  const [visibleGroups, setVisibleGroups] = useState({
    starlink: true, oneweb: true, stations: true, gps: true,
    beidou: true, glonass: true, galileo: true, iridium: true,
    weather: true, others: true,
  })
  const [speed, setSpeed] = useState(1)

  const dataRef = useRef({
    recs: [], lastFetch: 0, satcat: null, satcatRetryAt: 0,
    prevFrame: null, prevTime: 0, currFrame: null, currTime: 0, propSimTime: 0,
  })
  const positionsRef = useRef([])
  const frameRef = useRef(0)
  const simRef = useRef({ time: Date.now(), speed: 1, lastReal: 0 })
  const aliveRef = useRef(false)
  const loaderRef = useRef(null)
  const runRef = useRef(null)
  const progressTimerRef = useRef(null)
  const trackerRef = useRef(null)
  if (!trackerRef.current) trackerRef.current = createLoadTracker()

  // keepFrame=true:数据与已渲染的那份是同一份(渐进呈现下最终结果仍是本地快照),
  // 只更新状态元信息,不得重置 SGP4 推算帧(会造成画面跳变)。
  const applyResult = useCallback((r, { keepFrame = false } = {}) => {
    const cache = dataRef.current
    const now = Date.now()
    if (!keepFrame) {
      const recs = (r.recs || []).map((rec) => {
        // TLE 的 satnum 固定 5 位带前导零,SATCAT/DOM 查询需去掉
        const norad = String(Number(rec.satrec.satnum))
        return {
          id: norad,
          name: rec.name,
          norad,
          group: classify(rec.name),
          satrec: rec.satrec,
          lon: 0, lat: 0, alt: 0,
        }
      })
      cache.recs = recs
      cache.currFrame = null
      cache.propSimTime = 0
      positionsRef.current = recs
    }
    cache.lastFetch = now
    // 参考纪元用稳健 p99;本机时钟落后时按 0 处理,避免出现“-3 分钟前”
    setTleAge(Math.max(0, now - r.referenceEpochMs))
    setUpdatedAt(r.referenceEpochMs)
    setTleStatus(r.status)
    setTleSource(r.source)
    setStale(r.stale)
    setDegraded(r.degraded)
    setClockSkewMs(r.clockSkewMs)
    setTleDegradedReasons(r.degradedReasons)
    setTleSourceNotes(r.sourceNotes)
    setTleMeta(r.meta)
    setTleDropped(r.dropped)
    setTleWorkerCache(r.workerCache ?? null)
    setTleWorkerStaleAgeMs(r.workerStaleAgeMs ?? null)
    setTleRetryAfterS(Number.isFinite(Number(r.retryAfterS)) ? Number(r.retryAfterS) : null)
    setError(null)
    setTleRefreshError(null)
    setProgress(1)
  }, [])

  const flowRef = useRef(null)
  const runLoad = useCallback(async (force = false) => {
    const loader = loaderRef.current
    if (!loader) return undefined
    if (!flowRef.current || flowRef.current.loader !== loader) {
      flowRef.current = {
        loader,
        flow: createTleRunFlow({
          loader,
          tracker: trackerRef.current,
          apply: applyResult,
          hasData: () => dataRef.current.recs.length > 0,
          setFlags: ({ loading, refreshing }) => {
            setLoading(loading)
            setRefreshing(refreshing)
          },
          isAlive: () => aliveRef.current,
          beginRound: ({ hasData }) => {
            if (progressTimerRef.current) {
              clearTimeout(progressTimerRef.current)
              progressTimerRef.current = null
            }
            if (hasData) {
              // 后台刷新:不清空现有数据,只标记 refreshing
              setRefreshing(true)
            } else {
              setLoading(true)
              setProgress(0.2)
              setTleStatus('loading')
            }
          },
          // 已有数据时的刷新失败:保留旧数据并如实记“刷新失败”,不能覆盖成“加载失败”。
          // 不再把整模块打成 degraded —— 数据是否可信由数据年龄决定,来源失败只是提示性备注。
          onRefreshFailed: (r) => {
            // 稳定原因码,中文由 copy.js / TLE_REASON_COPY 翻译
            setTleRefreshError(r.error || 'refresh-failed')
            setTleRetryAfterS(Number.isFinite(Number(r.retryAfterS)) ? Number(r.retryAfterS) : null)
          },
          onFatalError: (r) => {
            setError(r.error || 'tle-unavailable')
            setTleStatus('error')
            setTleRetryAfterS(Number.isFinite(Number(r.retryAfterS)) ? Number(r.retryAfterS) : null)
          },
          settleProgress: () => {
            progressTimerRef.current = setTimeout(() => {
              if (aliveRef.current) setProgress(0)
            }, 600)
          },
        }),
      }
    }
    return flowRef.current.flow.run(force)
  }, [applyResult])

  // 数据加载:创建 loader(卸载时 dispose 中止 in-flight 请求)+ 轮询 + 可见性恢复
  useEffect(() => {
    if (!enabled) return
    aliveRef.current = true
    const loader = createTleLoader({
      fetchText,
      parse: parseTLE,
      urls: FULL_URLS,
      policy: TLE_POLICY,
      minRecords: MIN_RECORDS,
      storage: backoffStorage,
    })
    loaderRef.current = loader
    runRef.current = (force) => runLoad(force)
    runLoad(false)

    const maybeRefresh = () => {
      const hidden = typeof document !== 'undefined' && document.hidden
      if (shouldPoll({ lastFetch: dataRef.current.lastFetch, now: Date.now(), hidden })) runLoad(false)
    }
    const timer = setInterval(maybeRefresh, POLL_CHECK_MS)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', maybeRefresh)

    return () => {
      aliveRef.current = false
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', maybeRefresh)
      loader.dispose()
      if (loaderRef.current === loader) loaderRef.current = null
      if (flowRef.current?.loader === loader) flowRef.current = null
      runRef.current = null
      if (progressTimerRef.current) clearTimeout(progressTimerRef.current)
    }
  }, [enabled, runLoad])

  // SATCAT 档案:延迟到空闲时加载,不阻塞首屏;卸载时取消空闲回调与请求
  useEffect(() => {
    if (!enabled) return
    const cache = dataRef.current
    if (cache.satcat || cache._satcatLoading) return
    const ctrl = new AbortController()
    let idleHandle = null
    let timer = null
    let retryTimer = null
    let disposed = false
    const scheduleRetry = (delayMs) => {
      if (!Number.isFinite(delayMs)) return
      retryTimer = setTimeout(run, Math.max(0, Math.min(delayMs, 2_147_483_000)))
    }
    const run = async () => {
      cache._satcatLoading = true
      try {
        const m = parseSatcat(await fetchFirstText(SATCAT_URLS, ctrl.signal))
        if (disposed || !aliveRef.current) return
        cache.satcat = m
        cache.satcatRetryAt = 0
        setSatinfo(m)
        setSatcatError(null)
        setSatcatRetryAfterS(null)
      } catch (e) {
        cache._satcatLoading = false
        if (disposed || !aliveRef.current || ctrl.signal.aborted) return
        const rawRetry = e?.retryAfterS == null || e.retryAfterS === '' ? NaN : Number(e.retryAfterS)
        const retryAfterS = Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : null
        const retryAt = retryAfterUntil(Date.now(), retryAfterS) ?? 0
        cache.satcatRetryAt = retryAt
        setSatcatError(e?.message != null ? e.message : String(e))
        setSatcatRetryAfterS(retryAfterS)
        // A-38:按上游 Retry-After 到点自动重试一次(再次失败会重新排期);不静默放弃本会话
        if (retryAt > 0) scheduleRetry(retryAt - Date.now())
      }
    }
    // 等待窗口内切回/重新启用不立即请求,但按剩余时间排期到点重试
    const waitMs = cache.satcatRetryAt > 0 ? cache.satcatRetryAt - Date.now() : 0
    if (waitMs > 0) {
      cache._satcatLoading = true
      scheduleRetry(waitMs)
    } else if (typeof window !== 'undefined' && window.requestIdleCallback) {
      cache._satcatLoading = true
      idleHandle = window.requestIdleCallback(run, { timeout: 8000 })
    } else {
      cache._satcatLoading = true
      timer = setTimeout(run, 4000)
    }
    return () => {
      disposed = true
      ctrl.abort()
      if (idleHandle != null && typeof window !== 'undefined' && window.cancelIdleCallback) {
        window.cancelIdleCallback(idleHandle)
      }
      if (timer) clearTimeout(timer)
      if (retryTimer) clearTimeout(retryTimer)
      cache._satcatLoading = false
    }
  }, [enabled])

  // 主推算循环
  useEffect(() => {
    if (!enabled) return
    const cache = dataRef.current
    const sim = simRef.current
    // 首次进入时把仿真时间对齐到当前真实时间(否则沿用上次挂载的时间,LEO 会偏几分钟)
    sim.time = Date.now()
    sim.lastReal = 0
    let raf, lastProp = 0, lastPanel = 0

    const tick = (realNow) => {
      if (sim.lastReal) sim.time += (realNow - sim.lastReal) * sim.speed
      sim.lastReal = realNow

      const n = cache.recs.length
      if (n) {
        const timeChanged = Math.abs(sim.time - cache.propSimTime) > 1
        if (!cache.currFrame || (timeChanged && realNow - lastProp >= PROP_INTERVAL)) {
          lastProp = realNow
          cache.prevFrame = cache.currFrame
          cache.prevTime = cache.currTime
          const frame = new Float32Array(n * 3)
          const t = new Date(sim.time)
          const gmst = gstime(t)
          for (let i = 0; i < n; i++) {
            try {
              const pv = propagate(cache.recs[i].satrec, t)
              if (pv && pv.position) {
                const geo = eciToGeodetic(pv.position, gmst)
                frame[i * 3] = degreesLong(geo.longitude)
                frame[i * 3 + 1] = degreesLat(geo.latitude)
                frame[i * 3 + 2] = geo.height * 1000
              } else {
                frame[i * 3 + 2] = -1e9
              }
            } catch {
              frame[i * 3 + 2] = -1e9
            }
          }
          cache.currFrame = frame
          cache.currTime = realNow
          cache.propSimTime = sim.time
        }

        // 暂停时不插值、不推进帧计数,渲染管线可以完全空闲
        if (sim.speed === 0 && cache.currFrame) {
          raf = requestAnimationFrame(tick)
          return
        }

        const { prevFrame, prevTime, currFrame, currTime } = cache
        let alpha = 1
        if (prevFrame && currTime > prevTime) {
          alpha = Math.min(1, Math.max(0, (realNow - prevTime) / (currTime - prevTime)))
        }
        const recs = cache.recs
        for (let i = 0; i < n; i++) {
          const rec = recs[i]
          const ci = i * 3
          const cx = currFrame[ci], cy = currFrame[ci + 1], cz = currFrame[ci + 2]
          if (cz < -1e8) { rec.alt = -1; continue }
          if (prevFrame && prevFrame[ci + 2] > -1e8) {
            let d = cx - prevFrame[ci]
            if (d > 180) d -= 360
            if (d < -180) d += 360
            let lon = prevFrame[ci] + d * alpha
            if (lon > 180) lon -= 360
            if (lon < -180) lon += 360
            rec.lon = lon
            rec.lat = prevFrame[ci + 1] + (cy - prevFrame[ci + 1]) * alpha
            rec.alt = prevFrame[ci + 2] + (cz - prevFrame[ci + 2]) * alpha
          } else {
            rec.lon = cx
            rec.lat = cy
            rec.alt = cz
          }
        }
        frameRef.current++

        if (realNow - lastPanel >= PANEL_INTERVAL) {
          lastPanel = realNow
          setSatellites(recs.filter((r) => r.alt > 0))
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [enabled])

  const setTimeSpeed = useCallback((s) => {
    simRef.current.speed = s
    setSpeed(s)
  }, [])
  const resetTime = useCallback(() => {
    simRef.current.time = Date.now()
  }, [])

  const getOrbitPath = useCallback((sat, points = 120) => {
    const rec = dataRef.current.recs.find((r) => r.norad === sat.norad)
    if (!rec) return []
    const t0 = simRef.current.time
    const periodMs = rec.satrec.no ? (2 * Math.PI / rec.satrec.no) * 60000 : 90 * 60000
    const path = []
    let prevLon = null
    for (let i = 0; i <= points; i++) {
      const t = new Date(t0 + (i / points) * periodMs)
      const pv = propagate(rec.satrec, t)
      if (!pv || !pv.position) continue
      const geo = eciToGeodetic(pv.position, gstime(t))
      // 经度连续化(公共工具):消除 ±180° 跳变,否则 deck.gl 会画出横穿地球的直线
      const lon = unwrapLongitude(prevLon, degreesLong(geo.longitude))
      prevLon = lon
      path.push([lon, degreesLat(geo.latitude), geo.height * 1000])
    }
    return path
  }, [])

  // 手动刷新:强制回源(并发时由 loader 合并,不会重复发请求)
  const refresh = useCallback(() => runRef.current?.(true) ?? Promise.resolve(), [])

  return {
    satellites, satinfo, loading, progress, error, updatedAt,
    tleAge, tleWarn: tleAge != null && tleAge > TLE_WARN_MS, tleExpired: tleAge != null && tleAge > TLE_EXPIRE_MS,
    // 数据可靠性契约(新增):
    //   refreshing      后台刷新中(不阻塞、不清空现有数据)
    //   stale           数据不新鲜(参考纪元 > 24h 非实时 / > 7d 已过期)
    //   degraded        存在"数据本身"的可信度问题(时钟偏差、参考纪元在未来、快照过期/过旧、元数据不符);
    //                   来源刷新失败与离群记录隔离只作为提示性备注,不触发整模块降级
    //   clockSkewMs     数据比本机时钟超前的毫秒数(0 表示无偏差;数据落后属于 stale,不算偏差)
    //   tleStatus       idle | loading | fresh | stale | expired | empty | error
    //   tleSource       local | worker | null
    //   tleDegradedReasons / tleSourceNotes  稳定原因码数组
    //   tleMeta         构建期元数据(已严格校验;缺失/不符时为 null)
    //   tleDropped      被隔离的严重未来纪元记录
    //   tleRefreshError 有数据时后台刷新失败的错误(不覆盖 error)
    refreshing, stale, degraded, clockSkewMs,
    tleStatus, tleSource, tleDegradedReasons, tleSourceNotes, tleMeta, tleDropped, tleRefreshError,
    // Worker 响应头契约:X-Cache(HIT/MISS/STALE)、stale 副本年龄(毫秒)与 Retry-After(秒)
    tleWorkerCache, tleWorkerStaleAgeMs, tleRetryAfterS,
    // SATCAT 档案失败信号:详情区展示原因与等待窗口
    satcatError, satcatRetryAfterS,
    visibleGroups, setVisibleGroups,
    speed, setTimeSpeed, resetTime,
    simTimeRef: simRef, positionsRef, frameRef,
    getOrbitPath,
    refresh,
  }
}
