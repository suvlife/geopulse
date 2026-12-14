import { useEffect, useRef, useState, useCallback } from 'react'
import { windToCat } from '../utils/scales.js'
import { buildSampleTyphoon } from '../data/sampleTyphoon.js'
import { FRONTEND_TIMEOUTS, isRetryDeferred, retryAfterUntil } from './timeouts.js'
import { readWorkerHeaders } from '../utils/responseHeaders.js'

// istrongcloud 年度文件(active.json 已下线);直连优先,Worker 代理兜底
// 跨年兜底:1 月时当年文件尚不存在,回看上一年
const API = 'https://geopulse-api.guofeng.me'
const DIRECT = 'https://data.istrongcloud.com/v2/data/complex'

function listUrls(year = new Date().getFullYear()) {
  return [
    `${DIRECT}/${year}.json`,
    `${API}/typhoon/list?year=${year}`,
  ]
}

// 列表:当年文件可能"请求成功但数组为空"(年初无台风/休渔期),
// 空数组不能当作成功直接返回,否则永远回看不到上一年,页面会错误降级演示数据
export async function fetchList(signal, meta = null) {
  const y = new Date().getFullYear()
  let lastErr
  let retryAfterS = null
  // 当年列表是否成功取得(即使是空数组):只有核实过当年列表,UI 才能断言“当前无活跃台风”;
  // 当年请求失败/仅回退到上一年度时保持 false。成功响应头里的 Retry-After 也参与取最大值。
  let currentYearOk = false
  let fallbackCandidate = null
  const noteRetryAfter = (v) => {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) retryAfterS = retryAfterS == null ? n : Math.max(retryAfterS, n)
  }
  const mergeRetryInto = (target) => {
    if (!target) return
    const own = Number(target.retryAfterS)
    const best = Math.max(Number.isFinite(own) && own > 0 ? own : 0, retryAfterS ?? 0)
    if (best > 0) target.retryAfterS = best
  }
  for (const year of [y, y - 1]) {
    try {
      // 始终收集来源信号,即使调用方不传 meta;调用方 meta 只在成功返回时写入
      const yearMeta = {}
      const list = await fetchFirst(listUrls(year), signal, FRONTEND_TIMEOUTS.typhoonList, yearMeta)
      noteRetryAfter(yearMeta.retryAfterS)
      const isArray = Array.isArray(list)
      const all = (isArray ? list : []).filter((t) => t.tfbh || t.ident)
      // 任意年份的 Worker fallback 响应实际返回的是 year-1 的数据,不能记成请求年份。
      const fromFallback = yearMeta.source === 'fallback'
      const actualYear = fromFallback ? year - 1 : year
      // 当年核实成功:数组 + 非 fallback + 内容有效(空数组或至少一条含 tfbh/ident 的记录)
      const contentValid = isArray && (list.length === 0 || all.length > 0)
      if (year === y && isArray && !fromFallback && contentValid) currentYearOk = true
      if (fromFallback) {
        // 保留最接近当前年份的候选(y-1 优先于 y-2),不得覆盖已有更近候选
        if (all.length && (!fallbackCandidate || actualYear > fallbackCandidate.year)) {
          fallbackCandidate = { all, yearMeta, year: actualYear }
        }
        continue
      }
      if (all.length) {
        if (meta) {
          Object.assign(meta, yearMeta, { year: actualYear, currentYearOk })
          mergeRetryInto(meta)
        }
        return all
      }
    } catch (e) {
      if (signal?.aborted) throw e
      noteRetryAfter(e?.retryAfterS)
      lastErr = e
    }
  }
  if (fallbackCandidate) {
    if (meta) {
      Object.assign(meta, fallbackCandidate.yearMeta, {
        year: fallbackCandidate.year,
        currentYearOk,
      })
      mergeRetryInto(meta)
    }
    return fallbackCandidate.all
  }
  const err = lastErr || new Error('empty-list')
  if (retryAfterS != null) {
    const own = Number(err?.retryAfterS)
    err.retryAfterS = Number.isFinite(own) && own > 0
      ? Math.max(own, retryAfterS) : retryAfterS
  }
  throw err
}

const detailUrls = (id) => [
  `${DIRECT}/${id}.json`,
  `${API}/typhoon/detail?id=${id}`,
]

// 列表成功来源优先(direct/worker+primary/fallback);详情头只补充缓存信号
export function buildTyphoonOrigin(listMeta = {}, detailMeta = {}) {
  return {
    via: listMeta.via || detailMeta.via || null,
    source: listMeta.source ?? detailMeta.source ?? null,
    cache: listMeta.cache ?? detailMeta.cache ?? null,
    stale: Boolean(listMeta.stale || detailMeta.stale),
    staleAgeMs: listMeta.staleAgeMs ?? detailMeta.staleAgeMs ?? null,
    year: listMeta.year ?? null,
    // 仅当当年列表请求成功返回数组(含空数组)时为 true;往年回退/当年请求失败为 false
    currentYearOk: listMeta.currentYearOk === true,
  }
}

const AGENCY_MAP = {
  中国: 'CMA', 中央气象台: 'CMA',
  日本: 'JMA',
  美国: 'JTWC',
  中国香港: 'HKO',
  韩国: 'KMA',
  中国台湾: 'CWA',
  欧洲: 'ECMWF', 欧洲中期: 'ECMWF',
}

// 给 fetch 同时加外部取消信号与超时
function abortAfter(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal) return timeout
  return AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal
}

export async function fetchFirst(urls, signal, timeout = FRONTEND_TIMEOUTS.typhoonList, meta = null) {
  let lastErr
  let retryAfterS = null
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: abortAfter(signal, timeout) })
      if (!r.ok) {
        const err = new Error(`${r.status}`)
        // Retry-After 属于 Worker 响应头契约；错误路径也解析出来，供上层判断是否等待
        err.retryAfterS = readWorkerHeaders(r.headers).retryAfterS
        throw err
      }
      const data = await r.json()
      // DIRECT 是基地址,实际 URL 带 /${year}.json 或 /${id}.json,必须用 startsWith
      if (meta) {
        Object.assign(meta, { via: u.startsWith(DIRECT) ? 'direct' : 'worker' }, readWorkerHeaders(r.headers))
        // 成功响应若带 Retry-After,与此前失败源累计值取较大,不能因后续成功被覆盖丢失
        const hdrRetry = Number(meta.retryAfterS)
        const bestRetry = Math.max(
          Number.isFinite(hdrRetry) && hdrRetry > 0 ? hdrRetry : 0,
          retryAfterS ?? 0,
        )
        if (bestRetry > 0) meta.retryAfterS = bestRetry
      }
      return data
    } catch (e) {
      if (signal?.aborted) throw e
      // 逐源回退时任一源给出的 Retry-After 都要保留(取最大等待),不能被子源失败覆盖丢失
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

export function parseTime(s) {
  if (typeof s === 'number') return s < 1e12 ? s * 1000 : s // 兼容秒级时间戳
  const str = String(s || '').trim()
  if (!str) return NaN
  // 已带 Z / 时区偏移的时间不再追加 +08:00
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(str)) return new Date(str.replace(' ', 'T')).getTime()
  return new Date(`${str.replace(' ', 'T')}+08:00`).getTime()
}

// 风圈:优先 *_quad 四象限对象 {ne,se,sw,nw},退化为等半径
export function parseRadii(quad, single) {
  if (quad && typeof quad === 'object') {
    const { ne, se, sw, nw } = quad
    if (ne || se || sw || nw) return { ne: +ne || 0, se: +se || 0, sw: +sw || 0, nw: +nw || 0 }
  }
  const r = Number(single)
  if (r > 0) return { ne: r, se: r, sw: r, nw: r }
  return null
}

export function parseCat(strong, wind) {
  if (strong) {
    const m = String(strong).match(/\((\w+)\)/)
    if (m) {
      const code = m[1]
      if (code === 'SuperTY' || code === 'Super TY') return 'SuperTY'
      if (['TD', 'TS', 'STS', 'TY', 'STY'].includes(code)) return code
    }
    if (/超强台风/.test(strong)) return 'SuperTY'
    if (/强台风/.test(strong)) return 'STY'
    if (/^台风/.test(strong)) return 'TY'
    if (/强热带风暴/.test(strong)) return 'STS'
    if (/热带风暴/.test(strong)) return 'TS'
    if (/热带低压/.test(strong)) return 'TD'
  }
  return windToCat(wind || 0)
}

// 编号显示:202631 → 第 31 号(取后两位)
export function displayNo(id) {
  const digits = String(id || '').replace(/\D/g, '')
  if (!digits) return ''
  return digits.length > 4 ? digits.slice(-2) : digits
}

function normalize(raw) {
  const obj = Array.isArray(raw) ? raw[0] : raw
  if (!obj?.points?.length) return null
  const track = obj.points.map((p) => {
    const wind = Number(p.speed) || 0
    return {
      time: parseTime(p.time),
      coord: [Number(p.lng), Number(p.lat)],
      wind,
      pressure: Number(p.pressure) || null,
      power: Number(p.power) || null,
      moveSpeed: Number(p.move_speed ?? p.movespeed) || null,
      moveDir: p.move_dir ?? p.movedirection ?? '',
      cat: parseCat(p.strong, wind),
      r7: parseRadii(p.radius7_quad, p.radius7),
      r10: parseRadii(p.radius10_quad, p.radius10),
      r12: parseRadii(p.radius12_quad, p.radius12),
    }
  }).filter((p) => Number.isFinite(p.time) && Number.isFinite(p.coord[0]) && Number.isFinite(p.coord[1]))

  // 预报分散在最近若干个观测点上:从最新点向前扫描,按机构各取一份最新的,
  // 避免旧逻辑只读“最后一个带 forecast 的点”导致大部分机构预报丢失
  const forecasts = {}
  const points = obj.points
  const scanFrom = Math.max(0, points.length - 8)
  for (let i = points.length - 1; i >= scanFrom; i--) {
    const fc = points[i].forecast
    if (!Array.isArray(fc)) continue
    for (const f of fc) {
      const agency = AGENCY_MAP[f.sets ?? f.tm] || f.sets || f.tm || '其他'
      if (forecasts[agency]?.length) continue // 已取到更新的同机构预报
      const pts = (f.points || f.forecastpoints || [])
        .map((p) => {
          const wind = Number(p.speed) || 0
          return {
            time: parseTime(p.time),
            coord: [Number(p.lng), Number(p.lat)],
            wind,
            pressure: Number(p.pressure) || null,
            cat: parseCat(p.strong, wind),
            agency,
          }
        })
        .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.coord[0]) && Number.isFinite(p.coord[1]))
      if (pts.length) forecasts[agency] = pts.sort((a, b) => a.time - b.time)
    }
  }

  const id = String(obj.tfbh ?? obj.ident ?? obj.id)
  return {
    id,
    name: obj.name || obj.ename,
    enname: obj.ename || '',
    no: displayNo(id),
    active: obj.is_current === 1,
    endTime: obj.end_time || obj.endTime || '',
    track: track.sort((a, b) => a.time - b.time),
    forecasts,
  }
}

// 列表来源口径:只有“当年已验证 + 当前列表确有 is_current===1”才算 live;
// 往年数据即使 is_current===1、或当年验证为空后回看往年,都只能是 history(非实时)。
export function typhoonListState(listMeta, all, nowYear = new Date().getFullYear()) {
  const current = all.filter((t) => t.is_current === 1)
  const currentYearVerified = listMeta?.year === nowYear && listMeta?.currentYearOk === true
  return {
    current,
    source: currentYearVerified && current.length ? 'live' : 'history',
  }
}

// 刷新失败:已有真实数据时保留旧 state,但必须撤销“当前无活跃台风”的当年核实标记;
// 只有首次失败/演示态才降级演示台风。
export function typhoonErrorState(prev, message, retryAfterS) {
  if (prev.typhoons.length && prev.source !== 'sample') {
    return {
      ...prev,
      error: message,
      retryAfterS,
      origin: { ...(prev.origin || {}), currentYearOk: false },
    }
  }
  return {
    typhoons: [buildSampleTyphoon()],
    source: 'sample',
    error: message,
    updatedAt: Date.now(),
    retryAfterS,
  }
}

export function useTyphoons(enabled = true) {
  const [state, setState] = useState({
    typhoons: [],
    source: 'loading', // 'live' | 'history' | 'sample' | 'loading'
    error: null,
    updatedAt: null,
    // Worker 响应头契约:X-Source(primary/fallback) / X-Cache / X-Stale
    origin: null,
    // Retry-After(秒):仅作为可读等待说明与自动轮询门控,不伪造 0
    retryAfterS: null,
  })
  const seqRef = useRef(0)
  const ctrlRef = useRef(null)
  const retryUntilRef = useRef(0)

  // 把 Retry-After 写入门控窗口;返回规范化后的秒数(无效/缺失 -> null)
  const applyRetryAfter = (seconds) => {
    const s = seconds == null || seconds === '' ? NaN : Number(seconds)
    const normalized = Number.isFinite(s) && s > 0 ? s : null
    retryUntilRef.current = retryAfterUntil(Date.now(), normalized) ?? 0
    return normalized
  }

  const load = useCallback(async (options = {}) => {
    const manual = Boolean(options?.manual)
    // 自动轮询 / visibility 恢复在 Retry-After 等待窗口内不发上游请求;手动刷新可尝试
    if (!manual && isRetryDeferred(Date.now(), retryUntilRef.current)) return
    const seq = ++seqRef.current
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl

    try {
      const listMeta = {}
      const all = await fetchList(ctrl.signal, listMeta)
      if (seq !== seqRef.current) return

      // 活跃台风优先;都结束了则按编号/结束时间取最近 2 个供回看
      const { current, source } = typhoonListState(listMeta, all)
      const sorted = [...all].sort((a, b) => {
        const ea = String(a.end_time || ''), eb = String(b.end_time || '')
        if (ea !== eb) return eb.localeCompare(ea)
        return String(b.tfbh ?? b.ident).localeCompare(String(a.tfbh ?? a.ident))
      })
      const wanted = current.length ? current : sorted.slice(0, 2)

      // 每个详情请求独立 meta:并行请求不能写同一个可变对象(否则来源/缓存信号会互相覆盖)
      const detailResults = await Promise.all(
        wanted.slice(0, 4).map(async (t) => {
          const meta = {}
          try {
            // Worker 详情最坏 9s;12s 预算避免在合法回源完成前 abort(A-11)
            const raw = await fetchFirst(detailUrls(t.tfbh ?? t.ident), ctrl.signal, FRONTEND_TIMEOUTS.typhoonDetail, meta)
            return { typhoon: normalize(raw), meta }
          } catch (e) {
            // 详情失败路径同样保留 Retry-After(A-38),不能因 catch 吞掉
            if (Number.isFinite(Number(e?.retryAfterS)) && Number(e.retryAfterS) > 0) {
              meta.retryAfterS = Number(e.retryAfterS)
            }
            return { typhoon: null, meta }
          }
        })
      )
      if (seq !== seqRef.current) return
      const typhoons = detailResults.map((r) => r.typhoon).filter(Boolean)
      const retryCandidates = [listMeta.retryAfterS, ...detailResults.map((r) => r.meta?.retryAfterS)]
        .filter((v) => Number.isFinite(Number(v)) && Number(v) > 0)
        .map(Number)
      const retryAfterS = retryCandidates.length ? Math.max(...retryCandidates) : null
      if (!typhoons.length) {
        const err = new Error('no-detail')
        if (retryAfterS != null) err.retryAfterS = retryAfterS
        throw err
      }
      const detailMeta = detailResults.map((r) => r.meta).find((m) => m && (m.via || m.source || m.cache)) || {}
      const origin = buildTyphoonOrigin(listMeta, detailMeta)

      const normalizedRetry = applyRetryAfter(retryAfterS)
      setState({
        typhoons, source, error: null,
        updatedAt: Date.now(), origin, retryAfterS: normalizedRetry,
      })
    } catch (e) {
      if (seq !== seqRef.current || e.name === 'AbortError') return
      const retryAfterS = applyRetryAfter(e?.retryAfterS)
      // 定时刷新失败时保留上一份真实数据(只有首次失败才降级演示数据)
      setState((s) => typhoonErrorState(s, e.message, retryAfterS))
    }
  }, [])

  // A-36:只有当前模块激活时才轮询;页面隐藏时真正停掉定时器,回到前台立即补一次。
  // 首次进入(包括从其他模块切回)按需刷新,不破坏首屏加载与演示降级;
  // 若首次进入时页面已在后台,则等到可见再加载,不在隐藏标签页里打上游。
  useEffect(() => {
    if (!enabled) return
    let timer = null
    const start = () => {
      if (document.hidden) return
      load()
      if (!timer) timer = setInterval(() => { if (!document.hidden) load() }, 300000) // 5 分钟
    }
    const stop = () => { if (timer) { clearInterval(timer); timer = null } }
    const onVisible = () => { if (document.hidden) stop(); else start() }
    start()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisible)
      ctrlRef.current?.abort()
    }
  }, [enabled, load])

  // 手动刷新绕过 Retry-After 门控(用户明确要求立即重试)
  const refresh = useCallback(() => load({ manual: true }), [load])

  return { ...state, refresh }
}
