// 独立回归测试：线上 502 / 台风历史快照 / 船舶一直连接中的韧性修复。
// 全部离线驱动真实实现：Worker fetch 桩 + 内存 Cache、假 DO storage/WebSocket、
// 假浏览器 WebSocket + fake timers；不依赖真实网络。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import worker, { UPSTREAM, flightsWorstCaseMs } from '../worker/worker.js'
import { AISHub, AIS_OPEN_TIMEOUT_MS, classifyAisFrame } from '../worker/AISHub.js'
import { createShipStream, SHIP_CONNECT_TIMEOUT_MS } from '../src/hooks/useShips.js'
import {
  fetchList, buildTyphoonOrigin, typhoonListState, typhoonErrorState,
} from '../src/hooks/useTyphoons.js'
import { normalize, emergencyOf } from '../src/hooks/useFlights.js'
import { statusCopy, STATUS, resolveDataStatus } from '../src/utils/interaction.js'
import { FRONTEND_TIMEOUTS, isRetryDeferred, retryAfterUntil } from '../src/hooks/timeouts.js'
import { shipRetryDelayMs, SHIP_RETRY_LIMIT } from '../src/hooks/shipBackoff.js'

const SECRET = '{{SECRET_live_resilience_key}}'

const ORIG = {
  fetch: globalThis.fetch,
  caches: globalThis.caches,
  WebSocket: globalThis.WebSocket,
  WebSocketPair: globalThis.WebSocketPair,
}

let logSpy
let warnSpy

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (ORIG.fetch === undefined) delete globalThis.fetch
  else globalThis.fetch = ORIG.fetch
  if (ORIG.caches === undefined) delete globalThis.caches
  else globalThis.caches = ORIG.caches
  if (ORIG.WebSocket === undefined) delete globalThis.WebSocket
  else globalThis.WebSocket = ORIG.WebSocket
  if (ORIG.WebSocketPair === undefined) delete globalThis.WebSocketPair
  else globalThis.WebSocketPair = ORIG.WebSocketPair
})

/* ═══════════════════════════════════════════════════════════════
 * 通用假设施
 * ═══════════════════════════════════════════════════════════════ */
const makeCache = () => {
  const store = new Map()
  return {
    store,
    api: {
      match: async (req) => {
        const hit = store.get(req.url)
        return hit ? hit.clone() : undefined
      },
      put: async (req, res) => { store.set(req.url, res.clone()) },
      delete: async (req) => { store.delete(req.url) },
    },
  }
}

async function callWorker(path, { env = {}, cache = makeCache(), headers = {} } = {}) {
  globalThis.caches = { default: cache.api }
  const pending = []
  const ctx = { waitUntil: (p) => { pending.push(p) } }
  const res = await worker.fetch(
    new Request(`https://geopulse-api.guofeng.me${path}`, { headers }),
    env,
    ctx
  )
  await Promise.allSettled(pending)
  return { res, cache, pending }
}

const plane = (hex = 'abc123') => ({
  hex, flight: 'CA123', lat: 31, lon: 121, alt_baro: 30000, gs: 400, track: 90, seen_pos: 1,
})

const jsonRes = (payload, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
})

const flightsJson = (ac) => jsonRes({ ac })

const pendingUntilAbort = (init) => new Promise((_, reject) => {
  const signal = init?.signal
  if (!signal) return reject(new Error('missing AbortSignal'))
  if (signal.aborted) return reject(signal.reason ?? new Error('aborted'))
  signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
})

const delayedJson = (init, ms, ac) => new Promise((resolve, reject) => {
  const signal = init?.signal
  if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
  const timer = setTimeout(() => resolve(flightsJson(ac)), ms)
  signal?.addEventListener('abort', () => {
    clearTimeout(timer)
    reject(signal.reason ?? new Error('aborted'))
  }, { once: true })
})

/* ═══════════════════════════════════════════════════════════════
 * 1. Worker /flights 并行第二窗口与缓存一致性
 * ═══════════════════════════════════════════════════════════════ */
describe('Worker /flights 韧性边界', () => {
  it('契约基线：/flights 每源 9s×1，最坏 18s，前端等待 20s 覆盖', () => {
    expect(UPSTREAM['/flights']).toMatchObject({ timeoutMs: 9000, attempts: 1 })
    expect(flightsWorstCaseMs()).toBe(18000)
    expect(FRONTEND_TIMEOUTS.flights).toBeGreaterThanOrEqual(flightsWorstCaseMs())
    expect(FRONTEND_TIMEOUTS.flights).toBe(20000)
  })

  it('主源首次成功非空只请求一次；兼容 aircraft 字段并标记 adsb.lol', async () => {
    const cache = makeCache()
    const calls = []
    globalThis.fetch = async (input) => {
      calls.push(String(input))
      return jsonRes({ aircraft: [plane('legacy1')] })
    }
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('api.adsb.lol')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    expect(res.headers.get('X-Cache')).toBe('MISS')
    const body = await res.json()
    expect(body.source).toBe('adsb.lol')
    expect(body.ac).toHaveLength(1)
    expect(body.ac[0].hex).toBe('legacy1')
    expect(cache.store.values().next().value?.headers.get('Cache-Control')).toBe('public, max-age=180')
  })

  it('第二窗口备源先成功：abort 主源重试，winner 未中止，所有 timer 清理，缓存标记 adsb.fi', async () => {
    vi.useFakeTimers()
    const cache = makeCache()
    const calls = []
    let primaryRetryAborts = 0
    globalThis.fetch = (input, init) => {
      const url = String(input)
      const idx = calls.length
      calls.push({ url, init })
      if (idx === 0) return pendingUntilAbort(init) // 首次主源超时
      if (url.includes('api.adsb.lol')) {
        init?.signal?.addEventListener('abort', () => { primaryRetryAborts++ }, { once: true })
        return pendingUntilAbort(init)
      }
      return delayedJson(init, 1234, [plane('fi001')])
    }
    const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    let done = false
    p.then(() => { done = true })

    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(9000)
    expect(calls).toHaveLength(3)
    expect(calls[0].init.signal.aborted).toBe(true) // 首次超时已中止
    expect(calls[1].url).toContain('api.adsb.lol')
    expect(calls[2].url).toContain('opendata.adsb.fi')
    expect(calls[1].init.signal).not.toBe(calls[2].init.signal)

    await vi.advanceTimersByTimeAsync(1233)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const { res } = await p
    await vi.advanceTimersByTimeAsync(0)

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.fi')
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('X-Cache-Age')).toBe('0')
    const body = await res.json()
    expect(body.source).toBe('adsb.fi')
    expect(body.ac).toHaveLength(1)
    expect(calls[1].init.signal.aborted).toBe(true)
    expect(primaryRetryAborts).toBe(1)
    expect(calls[2].init.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    const cached = [...cache.store.values()][0]
    expect(cached?.headers.get('X-Source')).toBe('adsb.fi')
    expect(cached?.headers.get('Cache-Control')).toBe('public, max-age=180')
  })

  it('备源快速 403 不抢先结束且不 abort 仍进行的主源重试；主源慢成功胜出', async () => {
    vi.useFakeTimers()
    const cache = makeCache()
    const calls = []
    let backupAborts = 0
    globalThis.fetch = (input, init) => {
      const url = String(input)
      const idx = calls.length
      calls.push({ url, init })
      if (idx === 0) return pendingUntilAbort(init)
      if (url.includes('api.adsb.lol')) return delayedJson(init, 500, [plane('lol001')])
      init?.signal?.addEventListener('abort', () => { backupAborts++ }, { once: true })
      return Promise.resolve(new Response('forbidden', { status: 403 }))
    }
    const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    let done = false
    p.then(() => { done = true })

    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(9000)
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(0) // 让快速 403 结算
    expect(done).toBe(false)
    expect(calls[2].init.signal.aborted).toBe(false)
    expect(backupAborts).toBe(0)

    await vi.advanceTimersByTimeAsync(499)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const { res } = await p
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    expect((await res.json()).source).toBe('adsb.lol')
    expect(calls[1].init.signal.aborted).toBe(false)
    expect(calls[2].init.signal.aborted).toBe(false)
    expect(backupAborts).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(cache.store.values().next().value?.headers.get('X-Source')).toBe('adsb.lol')
  })

  it('第二窗口主源重试 200 非 JSON 不当作成功空结果：不重试也不抢跑，等备源成功', async () => {
    vi.useFakeTimers()
    const cache = makeCache()
    const calls = []
    globalThis.fetch = (input, init) => {
      const url = String(input)
      const idx = calls.length
      calls.push({ url, init })
      if (idx === 0) return Promise.resolve(new Response('upstream down', { status: 503 }))
      if (url.includes('api.adsb.lol')) {
        return Promise.resolve(new Response('not json', {
          status: 200, headers: { 'content-type': 'application/json' },
        }))
      }
      return delayedJson(init, 300, [plane('fi002')])
    }
    const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    let done = false
    p.then(() => { done = true })

    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(3) // 主源首次 503 后立即并行第二窗口
    expect(calls[0].url).toContain('api.adsb.lol')
    expect(calls[1].url).toContain('api.adsb.lol')
    expect(calls[2].url).toContain('opendata.adsb.fi')
    await vi.advanceTimersByTimeAsync(10)
    expect(done).toBe(false) // 主源坏 JSON 已结算，但备源仍在进行
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(290)
    const { res } = await p
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.fi')
    expect((await res.json()).source).toBe('adsb.fi')
    expect(calls).toHaveLength(3) // 坏 JSON 不触发主源重试
    expect(calls[1].init.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('主源 4xx 不重试主源；备源也失败时 502、错误含两源、无缓存写入', async () => {
    const cache = makeCache()
    const calls = []
    globalThis.fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('opendata.adsb.fi')) return new Response('backup down', { status: 503 })
      return new Response('not found', { status: 404 })
    }
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body.error).toContain('adsb.lol 404')
    expect(body.error).toContain('adsb.fi 503')
    expect(body.error.indexOf('adsb.lol')).toBeLessThan(body.error.indexOf('adsb.fi'))
    expect(calls).toHaveLength(2) // 主源只打一次 + 备源一次
    expect(calls[0]).toContain('api.adsb.lol')
    expect(calls[1]).toContain('opendata.adsb.fi')
    expect(cache.store.size).toBe(0)
  })

  it('双源失败：备源先失败也不提前 502；双方结束后原因按主源→备源固定顺序', async () => {
    vi.useFakeTimers()
    const cache = makeCache()
    const calls = []
    globalThis.fetch = (input, init) => {
      const url = String(input)
      const idx = calls.length
      calls.push({ url, init })
      if (idx === 0) return Promise.resolve(new Response('primary down', { status: 503 }))
      if (url.includes('api.adsb.lol')) {
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(new Response('still down', { status: 500 })), 100)
          init?.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true })
        })
      }
      return Promise.resolve(new Response('blocked', { status: 403 })) // 备源先失败
    }
    const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    let done = false
    p.then(() => { done = true })

    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(false) // 备源 403 先到，但主源重试未结束
    await vi.advanceTimersByTimeAsync(99)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const { res } = await p
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error).toContain('adsb.lol')
    expect(body.error).toContain('adsb.fi')
    // 备源先失败，错误仍按主源原因在前、备源在后排列
    expect(body.error.indexOf('adsb.fi')).toBeGreaterThan(body.error.lastIndexOf('adsb.lol'))
    expect(body.error).toContain('adsb.fi 403')
    expect(cache.store.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('成功缓存头与来源一致：备源成功 MISS→缓存副本→HIT 年龄递增', async () => {
    vi.useFakeTimers()
    const t0 = 1_800_000_000_000
    vi.setSystemTime(t0)
    const cache = makeCache()
    let calls = 0
    globalThis.fetch = async (input) => {
      calls++
      const url = String(input)
      if (url.includes('opendata.adsb.fi')) return flightsJson([plane('fi100')])
      return new Response('forbidden', { status: 403 })
    }
    const first = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(first.res.status).toBe(200)
    expect(first.res.headers.get('X-Cache')).toBe('MISS')
    expect(first.res.headers.get('X-Cache-Age')).toBe('0')
    expect(first.res.headers.get('X-Source')).toBe('adsb.fi')
    expect(first.res.headers.get('Access-Control-Expose-Headers')).toContain('X-Source')
    expect((await first.res.json()).source).toBe('adsb.fi')
    expect(calls).toBe(2)

    expect(cache.store.size).toBe(1)
    const cached = [...cache.store.values()][0]
    expect(cached.headers.get('X-Source')).toBe('adsb.fi')
    expect(cached.headers.get('X-Stored-At')).toBe(String(t0))
    expect(cached.headers.get('Cache-Control')).toBe('public, max-age=180')

    vi.setSystemTime(t0 + 45_000)
    globalThis.fetch = async () => { throw new Error('HIT must not fetch') }
    const second = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(second.res.status).toBe(200)
    expect(second.res.headers.get('X-Cache')).toBe('HIT')
    expect(second.res.headers.get('X-Cache-Age')).toBe('45')
    expect(second.res.headers.get('X-Source')).toBe('adsb.fi')
    expect(second.res.headers.get('Cache-Control')).toBe('public, max-age=30')
    const body = await second.res.json()
    expect(body.source).toBe('adsb.fi')
    expect(body.now).toBe(t0)
  })

  it('空结果 200 短缓存 30s，X-Source=none，HIT 仍一致', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    const cache = makeCache()
    let calls = 0
    globalThis.fetch = async (input) => {
      calls++
      if (String(input).includes('opendata.adsb.fi')) return new Response('forbidden', { status: 403 })
      return flightsJson([])
    }
    const first = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
    expect(first.res.status).toBe(200)
    expect(first.res.headers.get('X-Source')).toBe('none')
    expect(first.res.headers.get('X-Cache')).toBe('MISS')
    const firstBody = await first.res.json()
    expect(firstBody).toMatchObject({ ac: [], source: 'none' })
    expect(calls).toBe(2)
    expect(cache.store.values().next().value?.headers.get('Cache-Control')).toBe('public, max-age=30')

    vi.advanceTimersByTime(10_000)
    globalThis.fetch = async () => { throw new Error('HIT must not fetch') }
    const second = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
    expect(second.res.status).toBe(200)
    expect(second.res.headers.get('X-Cache')).toBe('HIT')
    expect(second.res.headers.get('X-Cache-Age')).toBe('10')
    expect(second.res.headers.get('X-Source')).toBe('none')
    expect(await second.res.json()).toMatchObject({ ac: [], source: 'none' })
  })

  it('跨层 R1：Worker 过滤非法飞机元素并缓存有效项；全无效继续备源；前端 normalize 不抛错', async () => {
    const valid = plane('abc123')
    const backupValid = plane('def456')
    const mixedRaw = [
      null,
      {},
      { hex: 'badlat', lat: 91, lon: 121 },
      { hex: 'badlon', lat: 31, lon: 181 },
      { hex: '', lat: 31, lon: 121 },
      { hex: 'nonnum', lat: '31', lon: 121 },
      { hex: 'badflight', lat: 31, lon: 121, flight: 123 },
      valid,
    ]

    // 混合有效+无效：仅保留有效元素，缓存与前端 normalize 都安全
    {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = async (input) => {
        calls.push(String(input))
        return flightsJson(mixedRaw)
      }
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(calls).toHaveLength(1)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      const body = await res.json()
      expect(body.ac).toEqual([valid])
      expect(body.source).toBe('adsb.lol')
      const cached = [...cache.store.values()][0]
      expect(cached).toBeTruthy()
      expect((await cached.clone().json()).ac).toEqual([valid])
      expect(() => normalize(body, body.now)).not.toThrow()
      const normalized = normalize(body, body.now)
      expect(normalized).toHaveLength(1)
      expect(normalized[0].hex).toBe('abc123')
    }

    // 主源 {ac:[null]} 全无效：继续请求备源并采用备源中的有效元素
    {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.includes('opendata.adsb.fi')) return flightsJson([null, {}, backupValid])
        return flightsJson([null])
      }
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(calls).toHaveLength(2)
      expect(calls[0]).toContain('api.adsb.lol')
      expect(calls[1]).toContain('opendata.adsb.fi')
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.ac).toEqual([backupValid])
      expect(body.source).toBe('adsb.fi')
      const cached = [...cache.store.values()][0]
      expect((await cached.clone().json()).ac).toEqual([backupValid])
      expect(() => normalize(body, body.now)).not.toThrow()
      expect(normalize(body, body.now).map((f) => f.hex)).toEqual(['def456'])
    }

    // 主源 {ac:[{}]} 与备源 {ac:[null]} 都全无效：200 空结果、短缓存、无非法元素
    {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.includes('opendata.adsb.fi')) return flightsJson([null])
        return flightsJson([{}])
      }
      const { res } = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
      expect(calls).toHaveLength(2)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('none')
      const body = await res.json()
      expect(body).toMatchObject({ ac: [], source: 'none' })
      const cached = [...cache.store.values()][0]
      expect(cached?.headers.get('Cache-Control')).toBe('public, max-age=30')
      expect((await cached.clone().json()).ac).toEqual([])
      expect(() => normalize(body, body.now)).not.toThrow()
      expect(normalize(body, body.now)).toEqual([])
    }
  })

  it('字段级校验：各字段异常形状过滤、合法 readsb 边界保留；坏元素不污染同批有效元素；全无效触发备源', async () => {
    const legalA = {
      hex: 'BOUND01', lat: 0, lon: 0, flight: '', r: '', t: '',
      alt_baro: 'ground', squawk: '7700', emergency: 'general',
    }
    const legalB = {
      hex: 'BOUND02', lat: -90, lon: 180, flight: 'CA1', r: 'B-1', t: 'A320',
      alt_baro: 0, squawk: '0700', gs: 0, dst: 0, baro_rate: 0, track: 0,
      true_heading: 0, calc_track: 0, seen_pos: 0, emergency: 'unknown',
    }
    const legalC = { hex: 'BOUND03', lat: 31, lon: 121, squawk: 7700 }
    const legalD = { hex: 'BOUND04', lat: 31, lon: 121, squawk: 700 }
    const legalE = { hex: 'BOUND05', lat: 31, lon: 121, squawk: '' }
    const legalF = { hex: 'BOUND06', lat: 31, lon: 121, squawk: '   ' }
    const legalG = {
      hex: 'BOUND07', lat: 31, lon: 121,
      alt_baro: null, squawk: null, emergency: null, gs: null,
    }
    const legal = [legalA, legalB, legalC, legalD, legalE, legalF, legalG]

    const bad = (field, value, i) => ({
      hex: `BAD${String(i).padStart(3, '0')}`, lat: 31, lon: 121, [field]: value,
    })
    const anomalies = []
    let n = 0
    for (const field of ['gs', 'dst', 'baro_rate', 'track', 'true_heading', 'calc_track', 'seen_pos']) {
      for (const value of [
        { toString: null }, [], [1], true, false, NaN, Infinity, -Infinity, {}, '123', '1e400',
      ]) anomalies.push(bad(field, value, n++))
    }
    for (const value of [
      { toString: null }, [7700], true, false, NaN, Infinity, -Infinity,
      -1, 1.5, 7700.5, 900, '7800', '7700x', '77777', '8888', 'constructor', '0x10', '7'.repeat(17),
    ]) anomalies.push(bad('squawk', value, n++))
    for (const value of [
      { toString: null }, [1], true, false, 123, NaN, Infinity,
      'x'.repeat(41), 'general\n', 'é', 'bad\u0000',
    ]) anomalies.push(bad('emergency', value, n++))
    for (const value of [
      { toString: null }, [], [100], true, false, NaN, Infinity, -Infinity, {}, '30000', 'GROUND', 'ground ',
    ]) anomalies.push(bad('alt_baro', value, n++))
    anomalies.push(
      { hex: 'BADSQ1', lat: 31, lon: 121, squawk: null, flight: { toString: null } },
      { hex: 'BADHA1', lat: 31, lon: 121, r: [1], t: true },
      { hex: '   ', lat: 31, lon: 121 },
      { hex: ['bad'], lat: 31, lon: 121 },
      { hex: 'BADLAT', lat: NaN, lon: 121 },
      { hex: 'BADLON', lat: 31, lon: Infinity },
    )

    // 自定义 json 返回原始对象，保留 NaN / ±Infinity 形状（JSON 文本无法表示 NaN）
    const cache = makeCache()
    const calls = []
    globalThis.fetch = async (input) => {
      calls.push(String(input))
      return { ok: true, status: 200, json: async () => ({ ac: [...anomalies, ...legal] }) }
    }
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(calls).toHaveLength(1)
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    const body = await res.json()
    expect(body.ac).toEqual(legal)
    expect(body.source).toBe('adsb.lol')
    const cached = [...cache.store.values()][0]
    expect((await cached.clone().json()).ac).toEqual(legal)
    expect(normalize(body, body.now)).toHaveLength(legal.length)

    // 真实 JSON 文本里的 1e400 解析为 Infinity：同样被 Worker 过滤
    {
      const raw = `{"ac":[${JSON.stringify(legalA)},` +
        '{"hex":"INF1","lat":31,"lon":121,"gs":1e400},' +
        '{"hex":"NINF1","lat":31,"lon":121,"alt_baro":-1e400},' +
        '{"hex":"OBJ1","lat":31,"lon":121,"squawk":{"toString":null}},' +
        '{"hex":"ARR1","lat":31,"lon":121,"emergency":[1]},' +
        `${JSON.stringify(legalC)}]}`
      const cache2 = makeCache()
      const calls2 = []
      globalThis.fetch = async (input) => {
        calls2.push(String(input))
        return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const { res: res2 } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache: cache2, env: {} })
      expect(calls2).toHaveLength(1)
      expect(res2.status).toBe(200)
      const body2 = await res2.json()
      expect(body2.ac).toEqual([legalA, legalC])
      const cached2 = [...cache2.store.values()][0]
      expect((await cached2.clone().json()).ac).toEqual([legalA, legalC])
    }

    // 主源全为异常字段元素时继续用备源，且缓存不含任何非法元素
    {
      const backupValid = { hex: 'GOODBK', lat: 31, lon: 121 }
      const invalidOnly = [
        { hex: 'X1', lat: 31, lon: 121, gs: true },
        { hex: 'X2', lat: 31, lon: 121, alt_baro: Infinity },
        { hex: 'X3', lat: 31, lon: 121, emergency: { toString: null } },
        { hex: 'X4', lat: 31, lon: 121, squawk: [7700] },
      ]
      const cache3 = makeCache()
      const calls3 = []
      globalThis.fetch = async (input) => {
        const url = String(input)
        calls3.push(url)
        if (url.includes('opendata.adsb.fi')) return flightsJson([backupValid])
        return { ok: true, status: 200, json: async () => ({ ac: invalidOnly }) }
      }
      const { res: res3 } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache: cache3, env: {} })
      expect(calls3).toHaveLength(2)
      expect(res3.status).toBe(200)
      expect(res3.headers.get('X-Source')).toBe('adsb.fi')
      const body3 = await res3.json()
      expect(body3.ac).toEqual([backupValid])
      const cached3 = [...cache3.store.values()][0]
      expect((await cached3.clone().json()).ac).toEqual([backupValid])
    }
  })

  it('缓存 HIT 清洗：历史缓存中的异常字段元素绝不返回；全无效收敛为空与 X-Source=none；年龄仍按服务端时间', async () => {
    vi.useFakeTimers()
    const t0 = 1_800_000_000_000
    vi.setSystemTime(t0 + 45_000)
    const primaryUrl = 'https://api.adsb.lol/v2/point/31/121/250'
    const keyUrl = `https://cache.geopulse.internal/v3?u=${encodeURIComponent(primaryUrl)}`
    const legalA = { hex: 'HIT01', lat: 31, lon: 121, alt_baro: 'ground', squawk: '7700', emergency: 'general' }
    const legalB = { hex: 'HIT02', lat: 31, lon: 121, squawk: 7700 }

    // 混合：旧缓存含 1e400→Infinity / 对象 / 数组 / 布尔等异常字段元素
    {
      const raw = `{"ac":[${JSON.stringify(legalA)},` +
        '{"hex":"INF1","lat":31,"lon":121,"gs":1e400},' +
        '{"hex":"OBJ1","lat":31,"lon":121,"track":{"toString":null}},' +
        '{"hex":"ARR1","lat":31,"lon":121,"squawk":[7700]},' +
        '{"hex":"BOOL1","lat":31,"lon":121,"emergency":true},' +
        `${JSON.stringify(legalB)}],"source":"adsb.lol","now":${t0}}`
      const cache = makeCache()
      cache.store.set(keyUrl, new Response(raw, {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=180' },
      }))
      let fetchCalls = 0
      globalThis.fetch = async () => { fetchCalls++; throw new Error('HIT must not fetch') }
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(fetchCalls).toBe(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Cache')).toBe('HIT')
      expect(res.headers.get('X-Cache-Age')).toBe('45')
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=30')
      const body = await res.json()
      expect(body).toMatchObject({ ac: [legalA, legalB], source: 'adsb.lol', now: t0 })
      expect(() => normalize(body, t0, 45_000)).not.toThrow()
      expect(normalize(body, t0, 45_000).map((f) => f.hex)).toEqual(['HIT01', 'HIT02'])
    }

    // 全无效：必须返回空数组，不把非法元素透传给前端
    {
      const raw = `{"ac":[` +
        '{"hex":"INF2","lat":31,"lon":121,"gs":1e400},' +
        '{"hex":"ARR2","lat":31,"lon":121,"squawk":[7700]},' +
        `{"hex":"OBJ2","lat":31,"lon":121,"track":{"toString":null}}],"source":"adsb.fi","now":${t0}}`
      const cache = makeCache()
      cache.store.set(keyUrl, new Response(raw, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=180',
          'x-stored-at': String(t0),
        },
      }))
      let fetchCalls = 0
      globalThis.fetch = async () => { fetchCalls++; throw new Error('HIT must not fetch') }
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(fetchCalls).toBe(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Cache')).toBe('HIT')
      expect(res.headers.get('X-Cache-Age')).toBe('45')
      expect(res.headers.get('X-Source')).toBe('none')
      const body = await res.json()
      expect(body).toEqual({ ac: [], source: 'none', now: t0 })
      expect(normalize(body, t0, 45_000)).toEqual([])
    }
  })

  it('前端 normalize / emergencyOf 字段异常不抛错并安全置空；数字与字符串紧急 squawk 均可识别', () => {
    const anomalous = {
      hex: 'SAFE01', lat: 31, lon: 121,
      alt_baro: { toString: null }, gs: [400], baro_rate: true, dst: NaN,
      track: Infinity, true_heading: { toString: null }, calc_track: '90',
      seen_pos: [1], squawk: { toString: null }, emergency: { toString: null },
      flight: { toString: null }, r: [], t: true,
    }
    let out
    expect(() => {
      out = normalize({
        ac: [
          anomalous, null, {}, [],
          { lat: 91, lon: 0 }, { lat: 0, lon: 181 },
          { lat: '31', lon: '121' },
        ],
      }, 1000)
    }).not.toThrow()
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      hex: 'SAFE01', callsign: 'SAFE01', reg: '', type: '',
      coord: [121, 31], onGround: false, altM: null, altFt: null,
      speedKmh: null, track: null, vrateMs: null, squawk: '',
      emergency: null, distKm: null, time: 1000, posAgeS: 0,
    })

    let nonFinite
    expect(() => {
      nonFinite = normalize({
        ac: [{
          hex: 'SAFE02', lat: 31, lon: 121,
          alt_baro: Infinity, gs: NaN, baro_rate: -Infinity, dst: Infinity,
          track: NaN, true_heading: Infinity, calc_track: NaN,
          seen_pos: NaN, squawk: 7700,
        }],
      }, 2000)
    }).not.toThrow()
    expect(nonFinite).toHaveLength(1)
    expect(nonFinite[0]).toMatchObject({
      altM: null, altFt: null, speedKmh: null, track: null,
      vrateMs: null, distKm: null, time: 2000, posAgeS: 0,
      squawk: '7700', emergency: 'general',
    })

    expect(emergencyOf({ squawk: 7700 })).toBe('general')
    expect(emergencyOf({ squawk: '7500' })).toBe('unlawful')
    expect(emergencyOf({ squawk: 7600 })).toBe('radio')
    expect(emergencyOf({ squawk: '7700', emergency: 'lifeguard' })).toBe('general')
    expect(emergencyOf({ squawk: '0700' })).toBeNull()
    expect(emergencyOf({ emergency: 'general' })).toBe('general')
    expect(emergencyOf({ squawk: true, emergency: ['general'] })).toBeNull()
    expect(emergencyOf({ squawk: [7700] })).toBeNull()
    expect(emergencyOf({ squawk: { toString: null } })).toBeNull()
    expect(emergencyOf(null)).toBeNull()
    expect(emergencyOf([])).toBeNull()
  })

  it('emergencyOf / normalize 不得把原型链属性名误当紧急代码', () => {
    const keys = ['constructor', 'toString', '__proto__', 'hasOwnProperty']
    const actual = Object.fromEntries(keys.map((k) => [k, emergencyOf({ squawk: k })]))
    expect(actual).toEqual(Object.fromEntries(keys.map((k) => [k, null])))

    const normalized = normalize({
      ac: keys.map((k, i) => ({ hex: `PROTO${i}`, lat: 31, lon: 121, squawk: k })),
    }, 3000)
    expect(normalized).toHaveLength(keys.length)
    expect(normalized.map((f) => f.emergency)).toEqual(keys.map(() => null))
  })

  it('并发胜出中止 loser 不产生 unhandledRejection（fetch 与 body 两条中止路径、两边胜出）', async () => {
    const unhandled = []
    const onUnhandled = (reason) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const scenarios = [
        { winner: 'backup', loser: 'primary', abortPhase: 'fetch' },
        { winner: 'backup', loser: 'primary', abortPhase: 'body' },
        { winner: 'primary', loser: 'backup', abortPhase: 'fetch' },
        { winner: 'primary', loser: 'backup', abortPhase: 'body' },
      ]
      for (const sc of scenarios) {
        const cache = makeCache()
        const calls = []
        let primaryAttempts = 0
        const hangingFetch = (init) => new Promise((_, reject) => {
          const signal = init?.signal
          if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        })
        const hangingBody = (init) => Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise((_, reject) => {
            const signal = init?.signal
            if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            }, { once: true })
          }),
        })
        const slowSuccess = (init, ac) => new Promise((resolve, reject) => {
          const signal = init?.signal
          const timer = setTimeout(() => resolve(flightsJson(ac)), 5)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        })
        globalThis.fetch = (input, init) => {
          const url = String(input)
          calls.push({ url, init })
          const isPrimary = url.includes('api.adsb.lol')
          if (isPrimary && primaryAttempts++ === 0) {
            return Promise.resolve(new Response('upstream', { status: 503 }))
          }
          const isWinner = (sc.winner === 'primary') === isPrimary
          if (isWinner) return slowSuccess(init, [plane(isPrimary ? 'p111' : 'b111')])
          return sc.abortPhase === 'fetch' ? hangingFetch(init) : hangingBody(init)
        }
        const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
        expect(res.status, JSON.stringify(sc)).toBe(200)
        expect(res.headers.get('X-Source'), JSON.stringify(sc)).toBe(sc.winner === 'primary' ? 'adsb.lol' : 'adsb.fi')
        expect(cache.store.values().next().value?.headers.get('X-Source'), JSON.stringify(sc))
          .toBe(sc.winner === 'primary' ? 'adsb.lol' : 'adsb.fi')
        // 确定 loser 的 signal 已被中止（calls[1] 主源重试 / calls[2] 备源）
        const loserCall = sc.loser === 'primary' ? calls[1] : calls[2]
        expect(loserCall.url, JSON.stringify(sc)).toContain(sc.loser === 'primary' ? 'api.adsb.lol' : 'opendata.adsb.fi')
        expect(loserCall.init.signal.aborted, JSON.stringify(sc)).toBe(true)
        const winnerCall = sc.winner === 'primary' ? calls[1] : calls[2]
        expect(winnerCall.init.signal.aborted, JSON.stringify(sc)).toBe(false)
      }
      // 给 Node 机会派发可能遗留的 unhandledRejection 事件
      await new Promise((r) => setTimeout(r, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })
})

/* ═══════════════════════════════════════════════════════════════
 * 2. AISHub Durable Object：上游握手超时与连接生命周期
 * ═══════════════════════════════════════════════════════════════ */
class FakeWS {
  static instances = []
  static throwOnSend = false
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = { open: [], message: [], close: [], error: [] }
    this.sent = []
    this.closeArgs = null
    this.closeCalls = 0
    FakeWS.instances.push(this)
  }
  addEventListener(type, fn) { this.listeners[type].push(fn) }
  send(payload) {
    if (FakeWS.throwOnSend) throw new Error('send failed')
    this.sent.push(payload)
  }
  close(code = 1000, reason = '') {
    this.closeCalls++
    this.closeArgs = [code, reason]
    if (this.readyState === 3) return
    this.readyState = 3
    for (const fn of this.listeners.close) fn({ code, reason })
  }
  open() {
    this.readyState = 1
    for (const fn of this.listeners.open) fn({})
  }
  error() { for (const fn of this.listeners.error) fn({}) }
  async message(data) { for (const fn of this.listeners.message) await fn({ data }) }
}

const emitWS = (ws, type, ev = {}) => {
  for (const fn of ws.listeners[type] || []) fn(ev)
}

const makeDOState = () => {
  const map = new Map()
  const alarms = []
  const pending = []
  const state = {
    map,
    alarms,
    pending,
    storage: {
      get: async (k) => map.get(k),
      put: async (k, v) => {
        if (k && typeof k === 'object') {
          for (const [key, val] of Object.entries(k)) map.set(key, val)
        } else map.set(k, v)
      },
      delete: async (k) => { map.delete(k) },
      setAlarm: async (at) => { alarms.push(at) },
      deleteAlarm: async () => { alarms.length = 0 },
    },
    blockConcurrencyWhile: (fn) => { state.blocked = Promise.resolve(fn()) },
    waitUntil: (p) => { pending.push(p) },
  }
  return state
}

const makeDOClient = () => {
  const c = {
    sent: [],
    closed: [],
    readyState: 1,
    send(d) { c.sent.push(d) },
    close(code, reason) { c.closed.push([code, reason]) },
  }
  return c
}

const makePairSocket = () => {
  const listeners = { open: [], message: [], close: [], error: [] }
  const s = {
    readyState: 0,
    accepted: false,
    sent: [],
    closed: [],
    listeners,
    accept() { s.accepted = true; s.readyState = 1 },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = []
      listeners[type].push(fn)
    },
    send(d) { s.sent.push(d) },
    close(code, reason) { s.closed.push([code, reason]) },
    emit(type, ev = {}) {
      for (const fn of listeners[type] || []) fn(ev)
    },
  }
  return s
}

class FakeWebSocketPair {
  static latest = null
  constructor() {
    const client = makePairSocket()
    const server = makePairSocket()
    this[0] = client
    this[1] = server
    FakeWebSocketPair.latest = { client, server }
  }
}

const openAisPair = async (hub) => {
  const req = new Request('https://ais.internal/ws', { headers: { Upgrade: 'websocket' } })
  try {
    await hub.fetch(req)
  } catch {
    // Node 的 Response 不允许 101；listeners 与 connectUpstream 已在构造 Response 之前建立
  }
  return FakeWebSocketPair.latest
}

const validAisFrame = (mmsi = 412345678) => JSON.stringify({
  MessageType: 'PositionReport',
  Message: { PositionReport: { UserID: mmsi, Latitude: 31, Longitude: 121 } },
})

describe('AISHub 上游握手 open 超时与生命周期', () => {
  afterEach(() => {
    FakeWS.instances = []
    FakeWS.throwOnSend = false
    FakeWebSocketPair.latest = null
  })

  it('open 永不触发：10s 阈值边界、timeout/lastError/retry/alarm、清理 timer，旧事件不再二次排程', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    globalThis.WebSocket = FakeWS
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeDOClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)

    await hub.connectUpstream()
    const ws1 = FakeWS.instances.at(-1)
    expect(AIS_OPEN_TIMEOUT_MS).toBe(10000)
    expect(ws1).toBeTruthy()
    expect(hub.upstream).toBe(ws1)
    expect(hub.connecting).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(AIS_OPEN_TIMEOUT_MS - 1)
    expect(hub.upstream).toBe(ws1)
    expect(hub.connecting).toBe(true)
    expect(ws1.readyState).toBe(0)
    expect(hub.retry).toBe(0)
    expect(hub.lastError).toBeNull()
    expect(state.alarms).toHaveLength(0)

    vi.advanceTimersByTime(1)
    await vi.advanceTimersByTimeAsync(0)
    await Promise.allSettled(state.pending)
    expect(hub.upstream).toBeNull()
    expect(hub.connecting).toBe(false)
    expect(hub.subscribed).toBe(false)
    expect(ws1.readyState).toBe(3)
    expect(ws1.closeArgs).toEqual([1011, 'open timeout'])
    expect(hub.lastError?.category).toBe('timeout')
    expect(hub.consecutiveErrors).toBe(1)
    expect(hub.errorFrames).toBe(0)
    expect(hub.invalidFrames).toBe(0)
    expect(hub.retry).toBe(1)
    expect(hub.retryAt).toBe(Date.now() + 2000)
    expect(state.alarms).toEqual([hub.retryAt])
    expect(vi.getTimerCount()).toBe(0)
    expect(await state.storage.get('ais:lastError')).toEqual(hub.lastError)
    expect(JSON.stringify([...state.map.entries()])).not.toContain(SECRET)
    expect(JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls])).not.toContain(SECRET)

    // 旧连接的迟到 close/error/open/message 均不得改动新状态或重复排程
    const alarmsBefore = state.alarms.length
    emitWS(ws1, 'close', { code: 1006 })
    emitWS(ws1, 'error', {})
    emitWS(ws1, 'open', {})
    await ws1.message(validAisFrame())
    expect(hub.retry).toBe(1)
    expect(hub.retryAt).toBe(state.alarms[0])
    expect(state.alarms).toHaveLength(alarmsBefore)
    expect(hub.lastError).toEqual({ category: 'timeout', at: expect.any(Number) })
    expect(hub.msgEvents).toBe(0)
    expect(client.sent).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)

    // 新连接建立后，旧连接迟到事件也不得清掉新连接的握手 timer
    await hub.alarm()
    const ws2 = FakeWS.instances.at(-1)
    expect(ws2).not.toBe(ws1)
    expect(hub.upstream).toBe(ws2)
    expect(vi.getTimerCount()).toBe(1)
    emitWS(ws1, 'open', {})
    emitWS(ws1, 'error', {})
    emitWS(ws1, 'close', { code: 1006 })
    await ws1.message(validAisFrame())
    expect(hub.upstream).toBe(ws2)
    expect(vi.getTimerCount()).toBe(1)
    expect(hub.msgEvents).toBe(0)
    expect(hub.retry).toBe(1)
    expect(state.alarms).toHaveLength(1)

    vi.advanceTimersByTime(AIS_OPEN_TIMEOUT_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(hub.upstream).toBeNull()
    expect(ws2.closeArgs).toEqual([1011, 'open timeout'])
    expect(hub.retry).toBe(2)
    expect(state.alarms).toHaveLength(2)
  })

  it('客户端在 CONNECTING 期清空：清理握手 timer，关闭上游且不排程重连；迟到事件无副作用', async () => {
    vi.useFakeTimers()
    globalThis.WebSocket = FakeWS
    globalThis.WebSocketPair = FakeWebSocketPair
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const req = new Request('https://ais.internal/ws', { headers: { Upgrade: 'websocket' } })
    try {
      await hub.fetch(req)
    } catch {
      // Node 的 Response 不允许 101；listeners 与 connectUpstream 已在构造 Response 之前建立
    }
    const { server } = FakeWebSocketPair.latest || {}
    expect(server).toBeTruthy()
    expect(hub.clients.has(server)).toBe(true)
    const ws1 = FakeWS.instances.at(-1)
    expect(hub.upstream).toBe(ws1)
    expect(hub.connecting).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    server.emit('close')
    expect(hub.clients.size).toBe(0)
    expect(hub.upstream).toBeNull()
    expect(hub.connecting).toBe(false)
    expect(hub.subscribed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(state.alarms).toHaveLength(0)
    expect(hub.retry).toBe(0)
    expect(ws1.closeCalls).toBe(1)

    // 迟到事件：即使客户端已清空，也不得重连、排 alarm 或留下 timer
    emitWS(ws1, 'open', {})
    emitWS(ws1, 'error', {})
    emitWS(ws1, 'close', { code: 1006 })
    await ws1.message(validAisFrame())
    expect(hub.retry).toBe(0)
    expect(state.alarms).toHaveLength(0)
    expect(hub.upstream).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(FakeWS.instances).toHaveLength(1)
  })

  it('subscribe 抛错：记录 network/error、teardown 清理 timer、只排程一次重连且不外泄 Key', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    globalThis.WebSocket = FakeWS
    FakeWS.throwOnSend = true
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeDOClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)

    await hub.connectUpstream()
    const ws1 = FakeWS.instances.at(-1)
    ws1.open()
    await Promise.allSettled(state.pending)

    expect(hub.upstream).toBeNull()
    expect(hub.connecting).toBe(false)
    expect(hub.subscribed).toBe(false)
    expect(hub.errorFrames).toBe(1)
    expect(hub.consecutiveErrors).toBe(1)
    expect(hub.lastError?.category).toBe('network')
    expect(hub.retry).toBe(1)
    expect(hub.retryAt).toBe(Date.now() + 2000)
    expect(state.alarms).toEqual([hub.retryAt])
    expect(vi.getTimerCount()).toBe(0)
    expect(ws1.closeArgs).toEqual([1011, 'subscribe failed'])
    expect(client.sent).toHaveLength(0)
    expect(JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls])).not.toContain(SECRET)

    // 随后的真实 close 事件不应再排一次
    emitWS(ws1, 'close', { code: 1006 })
    emitWS(ws1, 'error', {})
    expect(hub.retry).toBe(1)
    expect(state.alarms).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('最后一个客户端 send 抛错：关闭上游、清理 openTimer、不排程重连；仍有健康客户端时上游保持', async () => {
    vi.useFakeTimers()
    globalThis.WebSocket = FakeWS

    // 单客户端坏掉：先模拟真实 open 后再收到有效帧
    {
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const bad = makeDOClient()
      bad.send = () => { throw new Error('client gone') }
      hub.clients.add(bad)
      hub.clientBox.set(bad, null)
      await hub.connectUpstream()
      const ws = FakeWS.instances.at(-1)
      ws.open()
      expect(hub.subscribed).toBe(true)
      await ws.message(validAisFrame())
      await Promise.allSettled(state.pending)
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
      expect(hub.upstream).toBeNull()
      expect(ws.readyState).toBe(3)
      expect(hub.connecting).toBe(false)
      expect(hub.subscribed).toBe(false)
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    }

    // 仍在 CONNECTING（openTimer 尚未清理）时 send 抛错也必须清掉 timer
    {
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const bad = makeDOClient()
      bad.send = () => { throw new Error('client gone') }
      hub.clients.add(bad)
      hub.clientBox.set(bad, null)
      await hub.connectUpstream()
      const ws = FakeWS.instances.at(-1)
      expect(hub.connecting).toBe(true)
      expect(vi.getTimerCount()).toBe(1)
      await ws.message(validAisFrame())
      expect(hub.upstream).toBeNull()
      expect(ws.readyState).toBe(3)
      expect(hub.connecting).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(hub.retry).toBe(0)
      // 原 open timeout 时间点到达也不得触发 timeout/error/retry
      vi.advanceTimersByTime(AIS_OPEN_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.lastError).toBeNull()
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    }

    // 还有健康客户端：只摘除坏客户端，上游保持打开并继续扇出
    {
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const bad = makeDOClient()
      bad.send = () => { throw new Error('client gone') }
      const good = makeDOClient()
      hub.clients.add(bad)
      hub.clients.add(good)
      hub.clientBox.set(bad, null)
      hub.clientBox.set(good, null)
      await hub.connectUpstream()
      const ws = FakeWS.instances.at(-1)
      ws.open()
      const frame = validAisFrame()
      await ws.message(frame)
      expect(hub.clients.has(bad)).toBe(false)
      expect(hub.clientBox.has(bad)).toBe(false)
      expect(hub.clients.has(good)).toBe(true)
      expect(hub.clientBox.has(good)).toBe(true)
      expect(hub.upstream).toBe(ws)
      expect(ws.readyState).toBe(1)
      expect(hub.subscribed).toBe(true)
      expect(good.sent).toEqual([frame])
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('未配置 AIS_API_KEY：关闭并清空客户端，不创建上游/socket timer/alarm', async () => {
    vi.useFakeTimers()
    globalThis.WebSocket = FakeWS
    const state = makeDOState()
    const hub = new AISHub(state, {})
    await state.blocked
    const client = makeDOClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)

    await hub.connectUpstream()
    expect(client.closed).toEqual([[1011, 'server misconfigured']])
    expect(hub.clients.size).toBe(0)
    expect(hub.upstream).toBeNull()
    expect(hub.connecting).toBe(false)
    expect(FakeWS.instances).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(state.alarms).toHaveLength(0)
    expect(hub.retry).toBe(0)
  })

  it('无 Key 且已有上游/多个客户端/clientBox/握手 timer/待执行 alarm：全部关闭清空并取消 alarm', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    globalThis.WebSocket = FakeWS
    const state = makeDOState()
    const hub = new AISHub(state, {})
    await state.blocked

    const c1 = makeDOClient()
    const c2 = makeDOClient()
    c2.close = () => { throw new Error('client close boom') }
    hub.clients.add(c1)
    hub.clients.add(c2)
    hub.clientBox.set(c1, [100, 20, 130, 40])
    hub.clientBox.set(c2, null)
    const lingering = new FakeWS('wss://stream.aisstream.io/v0/stream')
    lingering.readyState = 1
    hub.upstream = lingering
    hub.connecting = true
    hub.subscribed = true
    hub.openTimer = setTimeout(() => {}, AIS_OPEN_TIMEOUT_MS)
    hub.retryAt = Date.now() + 2000
    await state.storage.setAlarm(hub.retryAt)
    let deleteCalls = 0
    const baseDelete = state.storage.deleteAlarm
    state.storage.deleteAlarm = async () => {
      deleteCalls++
      await baseDelete()
    }
    const instancesBefore = FakeWS.instances.length

    await hub.connectUpstream()
    expect(c1.closed).toEqual([[1011, 'server misconfigured']])
    expect(c2.closed).toEqual([]) // close 抛错被吞掉，不影响摘除/清理
    expect(hub.clients.size).toBe(0)
    expect(hub.clientBox.size).toBe(0)
    expect(hub.upstream).toBeNull()
    expect(lingering.closeCalls).toBe(1)
    expect(hub.connecting).toBe(false)
    expect(hub.subscribed).toBe(false)
    expect(hub.openTimer).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(deleteCalls).toBeGreaterThanOrEqual(1)
    expect(state.alarms).toHaveLength(0)
    expect(FakeWS.instances).toHaveLength(instancesBefore)
    expect(hub.retry).toBe(0)

    // 没有客户端但残留上游/视野映射/alarm 时同样收尾
    const lingering2 = new FakeWS('wss://stream.aisstream.io/v0/stream')
    lingering2.readyState = 1
    hub.upstream = lingering2
    hub.connecting = true
    hub.clientBox.set('stale', null)
    await state.storage.setAlarm(Date.now() + 5000)
    await hub.connectUpstream()
    expect(hub.upstream).toBeNull()
    expect(lingering2.closeCalls).toBe(1)
    expect(hub.clientBox.size).toBe(0)
    expect(hub.connecting).toBe(false)
    expect(state.alarms).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('最后一个客户端离开：仍有其他客户端时保持上游与待执行 alarm；最后离开时关闭上游并取消 alarm，无空闲定时', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    globalThis.WebSocket = FakeWS
    globalThis.WebSocketPair = FakeWebSocketPair
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked

    const p1 = await openAisPair(hub)
    const p2 = await openAisPair(hub)
    await Promise.allSettled(state.pending)
    const ws = hub.upstream
    expect(ws).toBeTruthy()
    expect(hub.clients.size).toBe(2)
    expect(hub.connecting).toBe(true)
    expect(vi.getTimerCount()).toBe(1) // 握手 timer

    // 模拟已排程重连 alarm（例如上游错误后的退避）
    hub.scheduleReconnect()
    expect(state.alarms).toHaveLength(1)
    const scheduledRetryAt = state.alarms[0]
    let deleteCalls = 0
    const baseDelete = state.storage.deleteAlarm
    state.storage.deleteAlarm = async () => {
      deleteCalls++
      await baseDelete()
    }

    // 非最后一个客户端离开：只摘除自己，上游、握手 timer、alarm 保持
    p1.server.emit('close')
    expect(hub.clients.size).toBe(1)
    expect(hub.clientBox.has(p1.server)).toBe(false)
    expect(hub.clientBox.has(p2.server)).toBe(true)
    expect(hub.upstream).toBe(ws)
    expect(hub.connecting).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    expect(state.alarms).toEqual([scheduledRetryAt])
    expect(deleteCalls).toBe(0)
    expect(ws.closeCalls).toBe(0)

    // 最后一个客户端离开：关闭上游、清理握手 timer、取消待执行 alarm，不排程重连
    p2.server.emit('close')
    expect(hub.clients.size).toBe(0)
    expect(hub.clientBox.size).toBe(0)
    expect(hub.upstream).toBeNull()
    expect(hub.connecting).toBe(false)
    expect(hub.subscribed).toBe(false)
    expect(ws.closeCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(deleteCalls).toBe(1)
    expect(state.alarms).toHaveLength(0)

    // 空闲推进期间不得有隐藏 timer/alarm；旧上游迟到事件也不得重建
    const instancesBefore = FakeWS.instances.length
    emitWS(ws, 'error', {})
    emitWS(ws, 'close', { code: 1006 })
    vi.advanceTimersByTime(60_000)
    await vi.advanceTimersByTimeAsync(0)
    await Promise.allSettled(state.pending)
    expect(FakeWS.instances).toHaveLength(instancesBefore)
    expect(state.alarms).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(hub.upstream).toBeNull()
  })

  it('嵌套 Message[type].error 归类 error 帧：从严 UserID 校验；不广播、不刷新 lastMessageAt、立即断开且只排程一次', async () => {
    const types = [
      'PositionReport', 'StandardClassBPositionReport',
      'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport',
    ]
    const frameFor = (type, uid, error) => {
      const body = {
        UserID: uid,
        ...(type.includes('PositionReport') ? { Latitude: 31, Longitude: 121 } : {}),
      }
      if (error !== undefined) body.error = error
      return JSON.stringify({ MessageType: type, Message: { [type]: body } })
    }
    const nestedFrame = (type, uid = 412345679, error = 'rate limit') => frameFor(type, uid, error)
    for (const type of types) {
      expect(classifyAisFrame(nestedFrame(type)), type).toEqual({ kind: 'error', category: 'rate_limit' })
    }
    expect(classifyAisFrame(JSON.stringify({
      Message: { ShipStaticData: { UserID: 412345678, error: 'Invalid APIKey' } },
    }))).toEqual({ kind: 'error', category: 'auth' })
    // 异常形状 UserID 在两类位置/静态帧都判非法；合法正数才 valid
    for (const type of types) {
      for (const uid of [true, [123], '123', 0, -1, null, {}, []]) {
        expect(classifyAisFrame(frameFor(type, uid)), `${type} ${JSON.stringify(uid)}`).toMatchObject({ kind: 'invalid' })
      }
      expect(classifyAisFrame(frameFor(type, 412345678)).kind).toBe('valid')
    }

    vi.useFakeTimers()
    const t0 = 1_800_000_000_000
    vi.setSystemTime(t0)
    globalThis.WebSocket = FakeWS
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeDOClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()
    const ws = FakeWS.instances.at(-1)
    ws.open()

    const good = validAisFrame(412345678)
    await ws.message(good)
    expect(hub.lastMessageAt).toBe(t0)
    expect(client.sent).toEqual([good])
    expect(hub.validMessages).toBe(1)

    vi.advanceTimersByTime(5000)
    const badNested = JSON.stringify({
      MessageType: 'PositionReport',
      Message: {
        PositionReport: {
          UserID: 412345679, Latitude: 31, Longitude: 121, error: 'Invalid APIKey',
        },
      },
    })
    await ws.message(badNested)
    expect(client.sent).toEqual([good]) // 不下发
    expect(hub.lastMessageAt).toBe(t0) // 不刷新
    expect(hub.validMessages).toBe(1)
    expect(hub.errorFrames).toBe(1)
    expect(hub.lastError?.category).toBe('auth')
    expect(hub.upstream).toBeNull()
    expect(ws.closeArgs).toEqual([1011, 'upstream error'])
    expect(ws.closeCalls).toBe(1)
    expect(hub.retry).toBe(1)
    expect(state.alarms).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)

    // 迟到有效帧/关闭事件不得再扇出、刷新 lastMessageAt 或重复排程
    await ws.message(validAisFrame(412345680))
    emitWS(ws, 'close', { code: 1006 })
    emitWS(ws, 'error', {})
    expect(client.sent).toEqual([good])
    expect(hub.lastMessageAt).toBe(t0)
    expect(hub.validMessages).toBe(1)
    expect(state.alarms).toHaveLength(1)
    expect(hub.retry).toBe(1)

    // UserID 非法形状同样：合法坐标/正数以外一律 invalid，不扇出、不刷新 lastMessageAt
    {
      FakeWS.instances = []
      const state2 = makeDOState()
      const hub2 = new AISHub(state2, { AIS_API_KEY: SECRET })
      await state2.blocked
      const client2 = makeDOClient()
      hub2.clients.add(client2)
      hub2.clientBox.set(client2, null)
      await hub2.connectUpstream()
      const ws2 = FakeWS.instances.at(-1)
      ws2.open()
      vi.setSystemTime(t0 + 10_000)
      const good2 = validAisFrame(412345678)
      await ws2.message(good2)
      expect(hub2.lastMessageAt).toBe(t0 + 10_000)
      vi.advanceTimersByTime(4000)
      for (const uid of [true, [123], '123']) {
        await ws2.message(JSON.stringify({
          MessageType: 'PositionReport',
          Message: { PositionReport: { UserID: uid, Latitude: 32, Longitude: 122 } },
        }))
      }
      expect(client2.sent).toEqual([good2])
      expect(hub2.lastMessageAt).toBe(t0 + 10_000)
      expect(hub2.invalidFrames).toBe(3)
      expect(hub2.validMessages).toBe(1)
      expect(hub2.upstream).toBeNull() // 连续 3 条非法帧触发断开
      expect(state2.alarms).toHaveLength(1)
    }
  })

  it('open 在 9999ms 到达：清理握手 timer；后续推进不再误断；旧连接迟到的 open 不清新连接 timer', async () => {
    vi.useFakeTimers()
    globalThis.WebSocket = FakeWS
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeDOClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()
    const ws1 = FakeWS.instances.at(-1)
    vi.advanceTimersByTime(AIS_OPEN_TIMEOUT_MS - 1)
    ws1.readyState = 1
    ws1.open()
    expect(hub.subscribed).toBe(true)
    expect(hub.connecting).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(ws1.sent).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(AIS_OPEN_TIMEOUT_MS * 3)
    expect(hub.upstream).toBe(ws1)
    expect(ws1.readyState).toBe(1)
    expect(ws1.closeArgs).toBeNull()
    expect(hub.retry).toBe(0)
    expect(state.alarms).toHaveLength(0)

    // 人为制造旧连接事件：不得影响当前已 open 的连接或任何状态
    emitWS(ws1, 'open', {})
    expect(ws1.sent).toHaveLength(1) // 不会重复订阅
    expect(hub.upstream).toBe(ws1)
  })
})

/* ═══════════════════════════════════════════════════════════════
 * 3. 前端 useShips createShipStream 状态机
 * ═══════════════════════════════════════════════════════════════ */
const makeFakeBrowserWS = ({ syncClose = false, closeBehavior = null } = {}) => {
  class FakeBrowserWS {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    static instances = []
    constructor(url) {
      this.url = url
      this.readyState = FakeBrowserWS.CONNECTING
      this.sent = []
      this.closeCalls = 0
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null
      FakeBrowserWS.instances.push(this)
    }
    send(data) { this.sent.push(data) }
    close() {
      this.closeCalls++
      const mode = closeBehavior || (syncClose ? 'sync' : 'default')
      if (mode === 'throw') throw new Error('close failed')
      if (mode === 'silent') return // 不派发 close 事件，也不改 readyState
      if (this.readyState === FakeBrowserWS.CLOSED) return
      this.readyState = FakeBrowserWS.CLOSED
      if ((mode === 'sync' || syncClose) && typeof this.onclose === 'function') this.onclose()
    }
    open() {
      this.readyState = FakeBrowserWS.OPEN
      if (typeof this.onopen === 'function') this.onopen()
    }
    emitClose(ev = {}) {
      this.readyState = FakeBrowserWS.CLOSED
      if (typeof this.onclose === 'function') this.onclose(ev)
    }
    emitError() {
      if (typeof this.onerror === 'function') this.onerror()
    }
    async emitMessage(data) {
      return this.onmessage?.({ data })
    }
  }
  return FakeBrowserWS
}

const positionFrame = (over = {}) => JSON.stringify({
  MessageType: 'PositionReport',
  Message: {
    PositionReport: {
      UserID: 412345678, Latitude: 31.25, Longitude: 121.5,
      Cog: 90, Sog: 12, TrueHeading: 92, ...over,
    },
  },
  MetaData: { ShipName: 'TEST VESSEL@@@@', ShipType: 70 },
})

const staticFrame = (over = {}) => JSON.stringify({
  MessageType: 'ShipStaticData',
  Message: {
    ShipStaticData: {
      UserID: 412345678, Name: 'EVER GIVEN@@@', Destination: 'SHANGHAI',
      Type: 70, ImoNumber: 9811000, CallSign: 'H3RC', Dimension: { A: 200, B: 199 }, ...over,
    },
  },
})

const makeShipHarness = (
  WebSocketImpl,
  connectTimeoutMs = SHIP_CONNECT_TIMEOUT_MS,
  { passSetShips = true, customInitDemo = null } = {}
) => {
  const state = {
    modes: [], errors: [], demos: 0, viewports: 0, viewportSockets: [],
    ships: [], shipUpdates: [],
  }
  const shipsRef = { current: new Map() }
  const pendingStaticRef = { current: new Map() }
  const wsRef = { current: null }
  const rememberStatic = (mmsi, st) => {
    const m = pendingStaticRef.current
    m.set(mmsi, { ...(m.get(mmsi) || {}), ...st })
  }
  const setShips = (next) => {
    state.ships = next
    state.shipUpdates.push(next)
  }
  const controller = createShipStream({
    shipsRef,
    pendingStaticRef,
    wsRef,
    rememberStatic,
    sendViewport: (ws) => { state.viewports++; state.viewportSockets.push(ws) },
    initDemo: () => {
      state.demos++
      if (customInitDemo) customInitDemo({ state, shipsRef, setShips })
    },
    setMode: (m) => state.modes.push(m),
    setError: (e) => state.errors.push(e),
    ...(passSetShips ? { setShips } : {}),
    WebSocketImpl,
    connectTimeoutMs,
  })
  return {
    controller,
    state,
    shipsRef,
    pendingStaticRef,
    wsRef,
    rawErrors: state.errors,
    errors: () => state.errors.filter(Boolean),
    liveCount: () => state.modes.filter((m) => m === 'live').length,
  }
}

describe('船舶前端 createShipStream 状态机边界', () => {
  it('握手超时 10s：同步/异步 close 回放都只递增一次 retry、只排程一次，迟到事件不复活连接', async () => {
    for (const syncClose of [false, true]) {
      vi.useFakeTimers()
      try {
        const FakeWS = makeFakeBrowserWS({ syncClose })
        const h = makeShipHarness(FakeWS)
        h.controller.start()
        expect(FakeWS.instances).toHaveLength(1)
        const ws1 = FakeWS.instances[0]
        expect(SHIP_CONNECT_TIMEOUT_MS).toBe(10000)

        vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS - 1)
        expect(ws1.closeCalls).toBe(0)
        expect(h.controller.retryRef.current).toBe(0)
        expect(h.controller.ctrl.connectTimer).not.toBeNull()
        expect(h.errors()).toHaveLength(0)

        vi.advanceTimersByTime(1)
        expect(ws1.closeCalls).toBe(1)
        expect(h.controller.ctrl.ws).toBeNull()
        expect(h.controller.ctrl.connectTimer).toBeNull()
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.errors()[0]).toContain('第 1 次')
        expect(h.errors()[0]).not.toContain('30 秒内未收到数据')
        expect(h.liveCount()).toBe(0)
        expect(vi.getTimerCount()).toBe(1) // 只剩余重连退避 timer

        // 旧 socket 迟到事件不得复活/重复排程
        ws1.open()
        await ws1.emitMessage(positionFrame())
        ws1.emitError()
        ws1.emitClose()
        expect(h.controller.ctrl.ws).toBeNull()
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.liveCount()).toBe(0)
        expect(h.shipsRef.current.size).toBe(0)
        expect(vi.getTimerCount()).toBe(1)

        vi.advanceTimersByTime(shipRetryDelayMs(1) - 1)
        expect(FakeWS.instances).toHaveLength(1)
        vi.advanceTimersByTime(1)
        expect(FakeWS.instances).toHaveLength(2)
        expect(h.controller.retryRef.current).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    }
  })

  it('open 在 9.999s 到达清理握手 timer；30s watchdog 从 open 起算且不误清新连接计数', () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]

    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS - 1)
    ws1.open()
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(h.controller.ctrl.msgTimer).not.toBeNull()
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.liveCount()).toBe(0)
    expect(h.state.viewports).toBe(1)

    vi.advanceTimersByTime(1) // 原握手超时点：不得关闭
    expect(ws1.closeCalls).toBe(0)
    expect(h.errors()).toHaveLength(0)

    vi.advanceTimersByTime(29998)
    expect(ws1.closeCalls).toBe(0)
    vi.advanceTimersByTime(1) // open 后满 30s
    expect(ws1.closeCalls).toBe(1)
    ws1.emitClose()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()).toHaveLength(1)
    expect(h.errors()[0]).toContain('30 秒内未收到数据')
    expect(h.errors()[0]).toContain('第 1 次')
    expect(h.liveCount()).toBe(0)
  })

  it('30s watchdog：ws.close 不派发/抛错/同步派发都幂等收尾；不双重重连或重复 timer，旧连接事件不影响新连接', async () => {
    for (const closeBehavior of ['silent', 'throw', 'sync']) {
      vi.useFakeTimers()
      try {
        const FakeWS = makeFakeBrowserWS({ closeBehavior })
        const h = makeShipHarness(FakeWS)
        h.controller.start()
        const ws1 = FakeWS.instances[0]
        ws1.open()
        expect(h.controller.ctrl.msgTimer).not.toBeNull()
        expect(h.errors()).toHaveLength(0)

        vi.advanceTimersByTime(29999)
        expect(ws1.closeCalls).toBe(0)
        expect(h.errors()).toHaveLength(0)
        expect(h.controller.retryRef.current).toBe(0)

        vi.advanceTimersByTime(1)
        expect(ws1.closeCalls).toBe(1)
        expect(h.controller.ctrl.ws).toBeNull()
        expect(h.controller.ctrl.msgTimer).toBeNull()
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.errors()[0]).toContain('30 秒内未收到数据')
        expect(h.errors()[0]).toContain('第 1 次')
        expect(vi.getTimerCount()).toBe(1) // 只剩一个重连退避 timer
        expect(h.liveCount()).toBe(0)

        // 旧 socket 迟到事件（含再次 close/open）不得二次递增或重复排程
        ws1.emitClose()
        ws1.emitError()
        ws1.open()
        await ws1.emitMessage(positionFrame({ UserID: 999999999 }))
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.shipsRef.current.size).toBe(0)
        expect(vi.getTimerCount()).toBe(1)
        expect(FakeWS.instances).toHaveLength(1)

        vi.advanceTimersByTime(shipRetryDelayMs(1) - 1)
        expect(FakeWS.instances).toHaveLength(1)
        vi.advanceTimersByTime(1)
        expect(FakeWS.instances).toHaveLength(2)
        const ws2 = FakeWS.instances[1]
        ws2.open()
        const newMsgTimer = h.controller.ctrl.msgTimer
        expect(newMsgTimer).not.toBeNull()
        expect(h.controller.ctrl.ws).toBe(ws2)
        expect(vi.getTimerCount()).toBe(1) // 只剩新连接 watchdog

        ws1.emitClose()
        ws1.emitError()
        await ws1.emitMessage(positionFrame({ UserID: 888888888 }))
        expect(h.controller.ctrl.ws).toBe(ws2)
        expect(h.controller.ctrl.msgTimer).toBe(newMsgTimer)
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.shipsRef.current.size).toBe(0)
        expect(ws2.closeCalls).toBe(0)
        expect(vi.getTimerCount()).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    }
  })

  it('UserID 严格数值校验：位置与两类静态帧拒绝 true/[123]/"123" 等；不进入 live、不重置 watchdog；嵌套 error 帧忽略', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws = FakeWS.instances[0]
    ws.open()

    const nestedErrorFrames = [
      JSON.stringify({
        MessageType: 'PositionReport',
        Message: { PositionReport: { UserID: 412345678, Latitude: 31, Longitude: 121, error: 'Invalid APIKey' } },
      }),
      JSON.stringify({
        MessageType: 'ShipStaticData',
        Message: { ShipStaticData: { UserID: 412345678, error: 'rate limit' } },
      }),
    ]
    const badIds = [true, [123], '123', 0, -1, null, '', {}, []]
    const badFrames = []
    for (const uid of badIds) {
      badFrames.push(positionFrame({ UserID: uid }))
      badFrames.push(JSON.stringify({
        MessageType: 'ShipStaticData',
        Message: { ShipStaticData: { UserID: uid, Name: 'BAD STATIC', Destination: 'X' } },
      }))
      badFrames.push(JSON.stringify({
        MessageType: 'StaticDataReport',
        Message: { StaticDataReport: { UserID: uid, ReportA: { Name: 'BAD REPORT' }, ReportB: { CallSign: 'BAD' } } },
      }))
    }

    vi.advanceTimersByTime(10000) // t=10000，watchdog 应在 t=30000 触发（不得被无效帧延后）
    for (const frame of [...nestedErrorFrames, ...badFrames]) await ws.emitMessage(frame)
    expect(h.liveCount()).toBe(0)
    expect(h.state.modes).not.toContain('live')
    expect(h.shipsRef.current.size).toBe(0)
    expect(h.pendingStaticRef.current.size).toBe(0)
    expect(h.controller.retryRef.current).toBe(0)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(19999)
    expect(ws.closeCalls).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ws.closeCalls).toBe(1)
    expect(h.errors()).toHaveLength(1)
    expect(h.errors()[0]).toContain('30 秒内未收到数据')
    expect(h.liveCount()).toBe(0)

    // 合法正数 UserID 的位置与静态帧正常进入 live / 待绑定静态信息
    vi.advanceTimersByTime(shipRetryDelayMs(1))
    const ws2 = FakeWS.instances[1]
    ws2.open()
    await ws2.emitMessage(positionFrame({ UserID: 412345678 }))
    expect(h.liveCount()).toBe(1)
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.rawErrors.at(-1)).toBeNull()
    expect([...h.shipsRef.current.keys()]).toEqual(['412345678'])

    await ws2.emitMessage(JSON.stringify({
      MessageType: 'ShipStaticData',
      Message: { ShipStaticData: { UserID: 412345679, Name: 'STATIC OK' } },
    }))
    await ws2.emitMessage(JSON.stringify({
      MessageType: 'StaticDataReport',
      Message: { StaticDataReport: { UserID: 412345680, ReportA: { Name: 'REPORT OK' } } },
    }))
    expect(h.pendingStaticRef.current.has('412345679')).toBe(true)
    expect(h.pendingStaticRef.current.has('412345680')).toBe(true)
    expect([...h.shipsRef.current.keys()]).toEqual(['412345678'])
  })

  it('无效/错误/哨兵帧不刷新 watchdog 不 markLive；有效位置/静态帧才 live 并重置 watchdog', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]
    ws1.open()

    vi.advanceTimersByTime(20000)
    const invalidFrames = [
      JSON.stringify({ error: 'Invalid APIKey' }),
      JSON.stringify({ MessageType: 'PositionReport', Message: {}, error: 'bad' }),
      JSON.stringify({ MessageType: 'UnknownThing', Message: { UnknownThing: { UserID: 412345678 } } }),
      JSON.stringify({ MessageType: 'PositionReport', Message: { PositionReport: { UserID: 0, Latitude: 31, Longitude: 121 } } }),
      JSON.stringify({ MessageType: 'PositionReport', Message: { PositionReport: { UserID: 412345678, Latitude: 91, Longitude: 181 } } }),
      JSON.stringify({ MessageType: 'PositionReport', Message: { PositionReport: { UserID: 412345678, Latitude: 0, Longitude: 0 } } }),
      JSON.stringify({ MessageType: 'ShipStaticData', Message: {} }),
      'not json',
    ]
    for (const frame of invalidFrames) await ws1.emitMessage(frame)
    expect(h.liveCount()).toBe(0)
    expect(h.shipsRef.current.size).toBe(0)
    expect(h.pendingStaticRef.current.size).toBe(0)
    expect(h.controller.retryRef.current).toBe(0)

    vi.advanceTimersByTime(9999) // t=29999，无效帧后 watchdog 未延后
    expect(ws1.closeCalls).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ws1.closeCalls).toBe(1)
    ws1.emitClose()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()[0]).toContain('30 秒内未收到数据')
    expect(h.liveCount()).toBe(0)

    vi.advanceTimersByTime(shipRetryDelayMs(1))
    expect(FakeWS.instances).toHaveLength(2)
    const ws2 = FakeWS.instances[1]
    ws2.open()
    expect(h.liveCount()).toBe(0) // open 本身不算 live，也不清零 retry
    expect(h.controller.retryRef.current).toBe(1)

    await ws2.emitMessage(positionFrame())
    expect(h.liveCount()).toBe(1)
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.shipsRef.current.size).toBe(1)
    const ship = [...h.shipsRef.current.values()][0]
    expect(ship.mmsi).toBe(412345678)
    expect(ship.name).toBe('TEST VESSEL')
    expect(ship.coord).toEqual([121.5, 31.25])

    vi.advanceTimersByTime(20000)
    await ws2.emitMessage(staticFrame({ Destination: 'NINGBO', Name: 'NEW NAME@@@' }))
    expect(ship.dest).toBe('NINGBO')
    expect(ship.name).toBe('NEW NAME')

    vi.advanceTimersByTime(29999)
    expect(ws2.closeCalls).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ws2.closeCalls).toBe(1)
  })

  it('二进制 ArrayBuffer/Blob 有效帧生效；旧 socket 迟到的异步 Blob 不污染新连接', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]
    ws1.open()

    const ab = new TextEncoder().encode(positionFrame()).buffer
    await ws1.emitMessage(ab)
    expect(h.liveCount()).toBe(1)
    expect(h.shipsRef.current.size).toBe(1)
    const blob = new Blob([positionFrame({ UserID: 412345679 })])
    await ws1.emitMessage(blob)
    expect(h.shipsRef.current.size).toBe(2)

    // 旧 socket 的 Blob.text() 异步待定；期间刷新建立新连接，旧结果到达时必须丢弃
    vi.useRealTimers()
    vi.useFakeTimers()
    const FakeWS2 = makeFakeBrowserWS()
    const h2 = makeShipHarness(FakeWS2)
    h2.controller.start()
    const oldWs = FakeWS2.instances[0]
    oldWs.open()
    let releaseBlob
    const pendingBlob = new Blob([positionFrame({ UserID: 412345680 })])
    pendingBlob.text = () => new Promise((resolve) => { releaseBlob = resolve })
    const pending = oldWs.emitMessage(pendingBlob)
    expect(typeof releaseBlob).toBe('function')

    h2.controller.refresh()
    expect(h2.controller.retryRef.current).toBe(1)
    await oldWs.emitMessage(positionFrame()) // 旧 socket 迟到字符串消息也被忽略
    vi.advanceTimersByTime(shipRetryDelayMs(1))
    expect(FakeWS2.instances).toHaveLength(2)
    const newWs = FakeWS2.instances[1]
    const newTimer = h2.controller.ctrl.connectTimer
    expect(h2.controller.ctrl.ws).toBe(newWs)

    releaseBlob(positionFrame({ UserID: 412345680 }))
    await pending
    await Promise.resolve()
    expect(h2.controller.ctrl.ws).toBe(newWs)
    expect(h2.controller.ctrl.connectTimer).toBe(newTimer)
    expect(h2.liveCount()).toBe(0)
    expect(h2.shipsRef.current.size).toBe(0)
    expect(h2.controller.retryRef.current).toBe(1)
  })

  it('手动 refresh 在握手超时边缘与已超时后：清理旧 timer、不双重报错/排程，超时后可立即重连', () => {
    for (const syncClose of [false, true]) {
      vi.useFakeTimers()
      try {
        const FakeWS = makeFakeBrowserWS({ syncClose })
        const h = makeShipHarness(FakeWS)
        h.controller.start()
        const ws1 = FakeWS.instances[0]
        vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS - 1)
        h.controller.refresh()
        expect(ws1.closeCalls).toBe(1)
        expect(h.controller.ctrl.connectTimer).toBeNull()
        expect(h.controller.ctrl.ws).toBeNull()
        expect(h.controller.retryRef.current).toBe(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.errors()[0]).toContain('第 1 次')

        // 越过原 10s 超时点：不得再产生超时错误/二次排程
        vi.advanceTimersByTime(1)
        expect(h.errors()).toHaveLength(1)
        expect(h.controller.retryRef.current).toBe(1)
        expect(FakeWS.instances).toHaveLength(1)
        // refresh 发生在 t=9999，退避 timer 在 t=12999 到点；此处已在 t=10000
        vi.advanceTimersByTime(shipRetryDelayMs(1) - 2)
        expect(FakeWS.instances).toHaveLength(1)
        vi.advanceTimersByTime(1)
        expect(FakeWS.instances).toHaveLength(2)
        expect(h.controller.retryRef.current).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    }

    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]
    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS) // 先超时，排程了 3s 后的 retryTimer
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.controller.ctrl.retryTimer).not.toBeNull()
    expect(vi.getTimerCount()).toBe(1)

    h.controller.refresh()
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.controller.ctrl.retryTimer).toBeNull()
    expect(FakeWS.instances).toHaveLength(2)
    const ws2 = FakeWS.instances[1]
    expect(h.controller.ctrl.ws).toBe(ws2)
    expect(h.controller.ctrl.connectTimer).not.toBeNull()
    expect(vi.getTimerCount()).toBe(1) // 只剩新连接握手 timer，旧退避已清
    expect(h.rawErrors.at(-1)).toBeNull()
    expect(h.state.modes.at(-1)).toBe('connecting')

    // 原退避到点也不得再多建一条连接
    vi.advanceTimersByTime(shipRetryDelayMs(1))
    expect(FakeWS.instances).toHaveLength(2)
    expect(h.controller.ctrl.ws).toBe(ws2)
    expect(h.controller.retryRef.current).toBe(0)
  })

  it('手 refresh 在 OPEN/live 时关闭旧连接、清 watchdog、重连后旧事件不影响新连接', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]
    ws1.open()
    await ws1.emitMessage(positionFrame())
    expect(h.liveCount()).toBe(1)
    expect(h.controller.ctrl.msgTimer).not.toBeNull()

    h.controller.refresh()
    expect(ws1.closeCalls).toBe(1)
    expect(h.controller.ctrl.ws).toBeNull()
    expect(h.controller.ctrl.msgTimer).toBeNull()
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()).toHaveLength(1)

    vi.advanceTimersByTime(shipRetryDelayMs(1))
    const ws2 = FakeWS.instances[1]
    expect(h.controller.ctrl.ws).toBe(ws2)
    expect(h.controller.ctrl.connectTimer).not.toBeNull()

    ws1.open()
    await ws1.emitMessage(positionFrame({ UserID: 999999999 }))
    ws1.emitClose()
    expect(h.controller.ctrl.ws).toBe(ws2)
    expect(h.controller.ctrl.connectTimer).not.toBeNull()
    expect(h.shipsRef.current.size).toBe(1)
    expect(h.controller.retryRef.current).toBe(1)
  })

  it('演示兜底 → 首个有效位置帧进入 live：setShips 同步清掉演示船；不传 setShips 仍兼容', async () => {
    vi.useFakeTimers()
    const Base = makeFakeBrowserWS()
    let failOnce = true
    class DemoThenWS extends Base {
      constructor(url) {
        if (failOnce) {
          failOnce = false
          throw new Error('constructor boom')
        }
        super(url)
      }
    }
    const demoShip = { id: '900000001', mmsi: 900000001, name: 'DEMO SHIP', live: false, coord: [120, 20] }
    const h = makeShipHarness(DemoThenWS, SHIP_CONNECT_TIMEOUT_MS, {
      passSetShips: true,
      customInitDemo: ({ state, shipsRef, setShips }) => {
        shipsRef.current = new Map([[demoShip.id, demoShip]])
        setShips([demoShip])
        state.modes.push('demo')
      },
    })
    h.controller.start()
    expect(h.state.demos).toBe(1)
    expect(h.state.modes).toContain('demo')
    expect(h.state.ships.map((s) => s.id)).toEqual(['900000001'])
    expect(DemoThenWS.instances).toHaveLength(0)

    h.controller.refresh()
    expect(DemoThenWS.instances).toHaveLength(1)
    const ws = DemoThenWS.instances[0]
    ws.open()
    expect(h.state.modes).not.toContain('live')

    const updatesBefore = h.state.shipUpdates.length
    await ws.emitMessage(positionFrame({ UserID: 412345678 }))
    expect(h.state.modes).toContain('live')
    expect(h.controller.retryRef.current).toBe(0)
    const liveUpdates = h.state.shipUpdates.slice(updatesBefore)
    expect(liveUpdates.length).toBeGreaterThanOrEqual(1)
    // 进入 live 后的每一次 setShips 都不得再带演示船；最新列表只含 live 船舶
    for (const list of liveUpdates) {
      expect(list.some((s) => s.id === '900000001')).toBe(false)
    }
    expect(h.state.ships.some((s) => s.id === '900000001')).toBe(false)
    expect(h.state.ships.map((s) => s.id)).toEqual(['412345678'])
    expect(h.state.ships.every((s) => s.live === true)).toBe(true)
    expect(liveUpdates.at(-1).map((s) => s.id)).toEqual(['412345678'])

    // 旧调用方不传 setShips：首帧仍应正常 live，不抛 TypeError
    const Base2 = makeFakeBrowserWS()
    const h2 = makeShipHarness(Base2, SHIP_CONNECT_TIMEOUT_MS, { passSetShips: false })
    h2.shipsRef.current = new Map([[demoShip.id, demoShip]])
    h2.controller.start()
    const ws2 = Base2.instances[0]
    ws2.open()
    await expect(ws2.emitMessage(positionFrame({ UserID: 412345679 }))).resolves.toBeUndefined()
    expect(h2.state.modes).toContain('live')
    expect(h2.controller.retryRef.current).toBe(0)
    expect(h2.shipsRef.current.has('412345679')).toBe(true)
    expect(h2.state.shipUpdates).toEqual([])
  })

  it('stop/cleanup 清理所有 timer 与 socket；旧事件不再推进重试或进入 live', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()
    const ws1 = FakeWS.instances[0]

    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS) // 超时并挂在退避 timer 上
    expect(h.controller.ctrl.retryTimer).not.toBeNull()
    expect(h.errors()).toHaveLength(1)
    h.controller.stop()
    expect(h.controller.ctrl.retryTimer).toBeNull()
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(h.controller.ctrl.msgTimer).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(120000)
    expect(FakeWS.instances).toHaveLength(1)
    ws1.open()
    await ws1.emitMessage(positionFrame())
    ws1.emitClose()
    ws1.emitError()
    expect(h.liveCount()).toBe(0)
    expect(h.shipsRef.current.size).toBe(0)
    expect(h.errors()).toHaveLength(1) // 只有超时那次
    expect(h.controller.retryRef.current).toBe(1)

    // OPEN 状态下 stop 同样清理 watchdog 与 socket
    const FakeWS2 = makeFakeBrowserWS()
    const h2 = makeShipHarness(FakeWS2)
    h2.controller.start()
    const liveWs = FakeWS2.instances[0]
    liveWs.open()
    expect(h2.controller.ctrl.msgTimer).not.toBeNull()
    h2.controller.stop()
    expect(h2.controller.ctrl.msgTimer).toBeNull()
    expect(liveWs.closeCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(120000)
    expect(FakeWS2.instances).toHaveLength(1)
    expect(h2.errors()).toHaveLength(0)
  })

  it('连续失败超过 SHIP_RETRY_LIMIT 切演示兜底且不再重连；手动 refresh 能重新连接并恢复 live', async () => {
    vi.useFakeTimers()
    const FakeWS = makeFakeBrowserWS()
    const h = makeShipHarness(FakeWS)
    h.controller.start()

    for (let attempt = 1; attempt <= SHIP_RETRY_LIMIT; attempt++) {
      vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS)
      expect(h.controller.retryRef.current, `attempt ${attempt}`).toBe(attempt)
      expect(h.errors().at(-1), `attempt ${attempt}`).toContain(`第 ${attempt} 次`)
      vi.advanceTimersByTime(shipRetryDelayMs(attempt))
      expect(FakeWS.instances, `attempt ${attempt}`).toHaveLength(attempt + 1)
    }
    // 第 7 次失败 → 演示数据兜底
    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS)
    expect(h.controller.retryRef.current).toBe(SHIP_RETRY_LIMIT + 1)
    expect(h.state.demos).toBe(1)
    expect(h.errors().at(-1)).toContain('连续多次重连失败')
    expect(h.errors().at(-1)).toContain('演示数据')
    expect(h.controller.ctrl.retryTimer).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(120000)
    expect(FakeWS.instances).toHaveLength(SHIP_RETRY_LIMIT + 1)

    // 手动 refresh 从演示兜底重新发起连接
    h.controller.refresh()
    expect(FakeWS.instances).toHaveLength(SHIP_RETRY_LIMIT + 2)
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.state.modes.at(-1)).toBe('connecting')
    expect(h.rawErrors.at(-1)).toBeNull()
    const wsNew = FakeWS.instances.at(-1)
    wsNew.open()
    expect(h.liveCount()).toBe(0)
    await wsNew.emitMessage(positionFrame())
    expect(h.liveCount()).toBe(1)
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.shipsRef.current.size).toBe(1)
    expect(h.controller.ctrl.msgTimer).not.toBeNull()
  })
})

/* ═══════════════════════════════════════════════════════════════
 * 4. 台风当年核实标记与 noActive 口径
 * ═══════════════════════════════════════════════════════════════ */
const yearFromTyphoonUrl = (url) => {
  const m = /\/(\d{4})\.json/.exec(url) || /[?&]year=(\d{4})/.exec(url)
  return m ? Number(m[1]) : null
}

const snapshotResponse = async (res) => {
  const body = await res.text()
  return {
    status: res.status,
    statusText: res.statusText,
    headers: [...res.headers.entries()],
    body,
  }
}

const replayResponse = (snap) => new Response(snap.body, {
  status: snap.status,
  statusText: snap.statusText,
  headers: snap.headers,
})

describe('台风 currentYearOk / noActive 边界', () => {
  it('当年 direct 坏 JSON 但 Worker 成功返回数组：currentYearOk=true 且 via=worker', async () => {
    const cur = new Date().getFullYear()
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = String(url)
      calls.push(u)
      if (u.startsWith('https://data.istrongcloud.com')) {
        return new Response('{broken json', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (yearFromTyphoonUrl(u) === cur) {
        return jsonRes([{ tfbh: `${cur}31`, name: 'CURRENT', is_current: 0 }])
      }
      return jsonRes([])
    }))
    try {
      const meta = {}
      const all = await fetchList(null, meta)
      expect(calls).toHaveLength(2)
      expect(calls[0]).toContain(`/${cur}.json`)
      expect(calls[1]).toContain(`typhoon/list?year=${cur}`)
      expect(all).toHaveLength(1)
      expect(meta).toMatchObject({ via: 'worker', year: cur, currentYearOk: true })
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin).toMatchObject({ via: 'worker', year: cur, currentYearOk: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年成功空数组后回退上一年成功：currentYearOk=true、year 标上一年，可进入“已停编回看”', async () => {
    const cur = new Date().getFullYear()
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = String(url)
      calls.push(u)
      const y = yearFromTyphoonUrl(u)
      if (y === cur) return jsonRes([])
      if (y === cur - 1 && u.startsWith('https://data.istrongcloud.com')) {
        return jsonRes([{ tfbh: `${cur - 1}29`, name: 'PREV', is_current: 0 }])
      }
      return new Response('down', { status: 503 })
    }))
    try {
      const meta = {}
      const all = await fetchList(null, meta)
      expect(all).toHaveLength(1)
      expect(all[0].tfbh).toBe(`${cur - 1}29`)
      expect(meta).toMatchObject({ year: cur - 1, currentYearOk: true, via: 'direct' })
      expect(calls).toHaveLength(2)
      expect(calls[0]).toContain(`/${cur}.json`)
      expect(calls[1]).toContain(`/${cur - 1}.json`)
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(true)
      expect(origin.year).toBe(cur - 1)
      const st = resolveDataStatus({ snapshot: true, count: all.length })
      expect(st).toBe(STATUS.SNAPSHOT)
      const copy = statusCopy(st, { module: 'typhoon', noActive: origin.currentYearOk === true })
      expect(copy.headline).toContain('当前无活跃台风')
      expect(copy.detail).toContain('以下为最近已停编的台风记录')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('跨层 R4：Worker /typhoon/list 当年失败回退上一年（X-Source: fallback）交给前端不得误判 currentYearOk；上一年也失败时保留候选', async () => {
    const y = new Date().getFullYear()
    const prevList = [
      { tfbh: `${y - 1}30`, name: 'PREV TYPHOON ALPHA', is_current: 0, note: 'historical snapshot record for resilience test' },
      { tfbh: `${y - 1}31`, name: 'PREV TYPHOON BETA', is_current: 0 },
    ]
    const prevBody = JSON.stringify(prevList)
    expect(new TextEncoder().encode(prevBody).byteLength).toBeGreaterThan(100)

    // 1) 真实调用 Worker fetch：当年上游 503，上一年成功 → 200 + X-Source: fallback
    const cache = makeCache()
    globalThis.caches = { default: cache.api }
    const upstreamCalls = []
    globalThis.fetch = async (input) => {
      const u = String(input)
      upstreamCalls.push(u)
      if (u.endsWith(`/${y}.json`)) return new Response('current down', { status: 503 })
      if (u.endsWith(`/${y - 1}.json`)) {
        return new Response(prevBody, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected worker upstream ${u}`)
    }
    const pending = []
    const wres = await worker.fetch(
      new Request(`https://geopulse-api.guofeng.me/typhoon/list?year=${y}`),
      {},
      { waitUntil: (p) => { pending.push(p) } }
    )
    await Promise.allSettled(pending)
    expect(wres.status).toBe(200)
    expect(wres.headers.get('X-Source')).toBe('fallback')
    expect(upstreamCalls).toHaveLength(2)
    expect(upstreamCalls[0]).toContain(`/${y}.json`)
    expect(upstreamCalls[1]).toContain(`/${y - 1}.json`)
    expect(cache.store.size).toBe(1)
    expect([...cache.store.values()][0].headers.get('X-Source')).toBe('fallback')
    const snapshot = await snapshotResponse(wres)
    expect(JSON.parse(snapshot.body)).toEqual(prevList)

    const workerYearUrl = `https://geopulse-api.guofeng.me/typhoon/list?year=${y}`
    const prevWorkerUrl = `https://geopulse-api.guofeng.me/typhoon/list?year=${y - 1}`
    const directYear = `https://data.istrongcloud.com/v2/data/complex/${y}.json`
    const directPrev = `https://data.istrongcloud.com/v2/data/complex/${y - 1}.json`

    // 2) 浏览器当年直连失败、Worker 返回该真实 fallback 响应；真正上一年直连成功
    {
      const calls = []
      globalThis.fetch = async (input) => {
        const u = String(input)
        calls.push(u)
        if (u === directYear) throw new Error('direct current down')
        if (u === workerYearUrl) return replayResponse(snapshot)
        if (u === directPrev) {
          return new Response(JSON.stringify(prevList), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`unexpected frontend fetch ${u}`)
      }
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toEqual(prevList)
      expect(calls).toEqual([directYear, workerYearUrl, directPrev])
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(y - 1)
      expect(meta.via).toBe('direct')
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      const copy = statusCopy(STATUS.SNAPSHOT, {
        module: 'typhoon', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.detail).not.toContain('当前没有活跃台风')
    }

    // 3) 真正上一年直连/Worker 也失败：仍保留 fallback 候选返回历史数据，currentYearOk=false
    {
      const calls = []
      globalThis.fetch = async (input) => {
        const u = String(input)
        calls.push(u)
        if (u === directYear) throw new Error('direct current down')
        if (u === workerYearUrl) return replayResponse(snapshot)
        if (u === directPrev) throw new Error('direct prev down')
        if (u === prevWorkerUrl) return new Response('prev worker down', { status: 503 })
        throw new Error(`unexpected frontend fetch ${u}`)
      }
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toEqual(prevList)
      expect(calls).toEqual([directYear, workerYearUrl, directPrev, prevWorkerUrl])
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(y - 1)
      expect(meta.via).toBe('worker')
      expect(meta.source).toBe('fallback')
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      expect(origin.source).toBe('fallback')
      expect(origin.year).toBe(y - 1)
      const copy = statusCopy(STATUS.SNAPSHOT, {
        module: 'typhoon', noActive: origin.currentYearOk === true,
        error: '刷新失败', retryAfterS: 60,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.headline).toContain('历史快照')
    }
  })

  it('跨层：Worker /typhoon/list 当年合法 [] 返回 primary 200 并缓存、不请求上一年；前端 currentYearOk=true 并回看上一年', async () => {
    const y = new Date().getFullYear()
    const cache = makeCache()
    globalThis.caches = { default: cache.api }
    const upstreamCalls = []
    globalThis.fetch = async (input) => {
      const u = String(input)
      upstreamCalls.push(u)
      if (u.endsWith(`/${y}.json`)) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`previous year must not be requested: ${u}`)
    }
    const pending = []
    const wres = await worker.fetch(
      new Request(`https://geopulse-api.guofeng.me/typhoon/list?year=${y}`),
      {},
      { waitUntil: (p) => { pending.push(p) } }
    )
    await Promise.allSettled(pending)
    expect(wres.status).toBe(200)
    expect(wres.headers.get('X-Source')).toBe('primary')
    expect(wres.headers.get('X-Cache')).toBe('MISS')
    expect(upstreamCalls).toHaveLength(1)
    expect(upstreamCalls[0]).toContain(`/${y}.json`)
    const snapshot = await snapshotResponse(wres)
    expect(JSON.parse(snapshot.body)).toEqual([])
    expect(cache.store.size).toBe(1)
    const cached = [...cache.store.values()][0]
    expect(cached.headers.get('X-Source')).toBe('primary')
    expect(cached.headers.get('Cache-Control')).toBe('public, max-age=300')
    expect(await cached.clone().text()).toBe('[]')

    // 二次 Worker 请求命中缓存，不访问上游
    const hitCalls = []
    globalThis.fetch = async (input) => { hitCalls.push(String(input)); throw new Error('HIT must not fetch') }
    const hitPending = []
    const wresHit = await worker.fetch(
      new Request(`https://geopulse-api.guofeng.me/typhoon/list?year=${y}`),
      {},
      { waitUntil: (p) => { hitPending.push(p) } }
    )
    await Promise.allSettled(hitPending)
    expect(wresHit.status).toBe(200)
    expect(wresHit.headers.get('X-Cache')).toBe('HIT')
    expect(wresHit.headers.get('X-Source')).toBe('primary')
    expect(await wresHit.json()).toEqual([])
    expect(hitCalls).toHaveLength(0)

    // 前端：当年直连失败 → Worker 返回真实 primary [] → currentYearOk=true，随后回看上一年数据
    const workerYearUrl = `https://geopulse-api.guofeng.me/typhoon/list?year=${y}`
    const directYear = `https://data.istrongcloud.com/v2/data/complex/${y}.json`
    const directPrev = `https://data.istrongcloud.com/v2/data/complex/${y - 1}.json`
    const prevList = [{ tfbh: `${y - 1}29`, name: 'OLD TYPHOON', is_current: 0 }]
    const frontendCalls = []
    globalThis.fetch = async (input) => {
      const u = String(input)
      frontendCalls.push(u)
      if (u === directYear) throw new Error('direct current down')
      if (u === workerYearUrl) return replayResponse(snapshot)
      if (u === directPrev) {
        return new Response(JSON.stringify(prevList), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected frontend fetch ${u}`)
    }
    const meta = {}
    const list = await fetchList(null, meta)
    expect(list).toEqual(prevList)
    expect(frontendCalls).toEqual([directYear, workerYearUrl, directPrev])
    expect(meta.currentYearOk).toBe(true)
    expect(meta.year).toBe(y - 1)
    expect(meta.via).toBe('direct')
    const origin = buildTyphoonOrigin(meta, {})
    expect(origin.currentYearOk).toBe(true)
    expect(origin.year).toBe(y - 1)
    const copy = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: origin.currentYearOk === true,
    })
    expect(copy.headline).toContain('当前无活跃台风')
    expect(copy.detail).toContain('以下为最近已停编的台风记录')
  })

  it('当年非空但全无效数组 + 上一年有效：currentYearOk=false、不误报（直连与跨层 Worker 主源）', async () => {
    const y = new Date().getFullYear()
    const invalid = [{ error: 'maintenance' }]
    const prevList = [{ tfbh: `${y - 1}31`, name: 'OLD', is_current: 0 }]
    const directYear = `https://data.istrongcloud.com/v2/data/complex/${y}.json`
    const directPrev = `https://data.istrongcloud.com/v2/data/complex/${y - 1}.json`

    // 直连当年返回非空但全无效数组
    {
      const calls = []
      globalThis.fetch = async (input) => {
        const u = String(input)
        calls.push(u)
        if (u === directYear) {
          return new Response(JSON.stringify(invalid), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (u === directPrev) {
          return new Response(JSON.stringify(prevList), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`unexpected fetch ${u}`)
      }
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toEqual(prevList)
      expect(calls).toEqual([directYear, directPrev])
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(y - 1)
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      const copy = statusCopy(STATUS.SNAPSHOT, {
        module: 'typhoon', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.detail).not.toContain('当前没有活跃台风')
    }

    // 跨层：Worker 上游当年返回超过 minBytes 的非空全无效数组，Worker 原样 200 primary；
    // 前端仍不得把它当“当年核实成功”
    const paddedInvalid = Array.from({ length: 4 }, (_, i) => ({
      error: 'maintenance',
      detail: `maintenance notice line ${i} `.repeat(4),
    }))
    const paddedBody = JSON.stringify(paddedInvalid)
    expect(new TextEncoder().encode(paddedBody).byteLength).toBeGreaterThan(100)
    const cache = makeCache()
    globalThis.caches = { default: cache.api }
    const workerYearUrl = `https://geopulse-api.guofeng.me/typhoon/list?year=${y}`
    globalThis.fetch = async () => new Response(paddedBody, {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    const pending = []
    const wres = await worker.fetch(
      new Request(workerYearUrl),
      {},
      { waitUntil: (p) => { pending.push(p) } }
    )
    await Promise.allSettled(pending)
    expect(wres.status).toBe(200)
    expect(wres.headers.get('X-Source')).toBe('primary')
    const snapshot = await snapshotResponse(wres)
    expect(JSON.parse(snapshot.body)).toEqual(paddedInvalid)

    globalThis.fetch = async (input) => {
      const u = String(input)
      if (u === directYear) throw new Error('direct current down')
      if (u === workerYearUrl) return replayResponse(snapshot)
      if (u === directPrev) {
        return new Response(JSON.stringify(prevList), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected fetch ${u}`)
    }
    const meta = {}
    const list = await fetchList(null, meta)
    expect(list).toEqual(prevList)
    expect(meta.currentYearOk).toBe(false)
    expect(meta.year).toBe(y - 1)
    const origin = buildTyphoonOrigin(meta, {})
    expect(origin.currentYearOk).toBe(false)
    const copy = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: origin.currentYearOk === true,
    })
    expect(copy.headline).not.toContain('当前无活跃台风')
  })

  it('当年非数组 / 双源坏 JSON / 双源 HTTP 失败后回退上一年成功：currentYearOk 必须为 false', async () => {
    const cur = new Date().getFullYear()
    const prevList = [{ tfbh: `${cur - 1}30`, name: 'PREV', is_current: 0 }]
    const cases = [
      { name: 'non-array object', current: () => jsonRes({ error: 'maintenance' }) },
      { name: 'bad JSON', current: () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }) },
      { name: 'http 503', current: () => new Response('down', { status: 503 }) },
    ]
    for (const c of cases) {
      const calls = []
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        const y = yearFromTyphoonUrl(u)
        if (y === cur) return c.current()
        if (y === cur - 1 && u.startsWith('https://data.istrongcloud.com')) return jsonRes(prevList)
        return new Response('down', { status: 503 })
      }))
      try {
        const meta = {}
        const all = await fetchList(null, meta)
        expect(all, c.name).toEqual(prevList)
        expect(meta.currentYearOk, c.name).toBe(false)
        expect(meta.year, c.name).toBe(cur - 1)
        expect(meta.via, c.name).toBe('direct')
        const origin = buildTyphoonOrigin(meta, {})
        expect(origin.currentYearOk, c.name).toBe(false)
        const st = resolveDataStatus({ snapshot: true, count: all.length })
        expect(st, c.name).toBe(STATUS.SNAPSHOT)
        const copy = statusCopy(st, { module: 'typhoon', noActive: origin.currentYearOk === true })
        expect(copy.headline, c.name).toContain('历史快照')
        expect(copy.headline, c.name).not.toContain('当前无活跃台风')
        expect(copy.detail, c.name).not.toContain('当前没有活跃台风')
        // 当年失败（双源）时确实尝试了 direct + worker 两个地址
        if (c.name !== 'non-array object') {
          expect(calls.filter((u) => yearFromTyphoonUrl(u) === cur), c.name).toHaveLength(2)
        }
      } finally {
        vi.unstubAllGlobals()
      }
    }
  })

  it('当年成功空数组但上一年失败：抛错且不得把 currentYearOk=true 写进 meta，Retry-After 保留', async () => {
    const cur = new Date().getFullYear()
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = String(url)
      if (yearFromTyphoonUrl(u) === cur) return jsonRes([])
      return new Response('down', { status: 503, headers: { 'Retry-After': '1800' } })
    }))
    try {
      const meta = {}
      let caught = null
      try {
        await fetchList(null, meta)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeTruthy()
      expect(caught.retryAfterS).toBe(1800)
      expect(meta.currentYearOk).toBeUndefined()
      expect(Object.keys(meta)).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('buildTyphoonOrigin 只承认 listMeta.currentYearOk === true；detail 不能证明当年已核实', () => {
    expect(buildTyphoonOrigin({ currentYearOk: true }).currentYearOk).toBe(true)
    for (const bad of [1, 'true', {}, [], null, undefined]) {
      expect(buildTyphoonOrigin({ currentYearOk: bad }).currentYearOk).toBe(false)
    }
    expect(buildTyphoonOrigin({}, { currentYearOk: true }).currentYearOk).toBe(false)
    expect(buildTyphoonOrigin().currentYearOk).toBe(false)
  })

  it('链式 fallback：y→y-1 候选不被 y-1→y-2 覆盖；仅 y-2 时年份写 y-2；候选返回合并最大 Retry-After 并进入门控', async () => {
    const y = new Date().getFullYear()
    const DIRECT = 'https://data.istrongcloud.com/v2/data/complex'
    const WORKER = 'https://geopulse-api.guofeng.me/typhoon/list?year='
    const directY = `${DIRECT}/${y}.json`
    const directPrev = `${DIRECT}/${y - 1}.json`
    const workerY = `${WORKER}${y}`
    const workerPrev = `${WORKER}${y - 1}`
    const failRes = (retry) => new Response('down', {
      status: 503,
      headers: retry != null ? { 'Retry-After': String(retry) } : {},
    })
    const workerFallback = (list, retry) => new Response(JSON.stringify(list), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'X-Source': 'fallback',
        ...(retry != null ? { 'Retry-After': String(retry) } : {}),
      },
    })
    const y1List = [{ tfbh: `${y - 1}30`, name: 'Y1 CANDIDATE', is_current: 1 }]
    const y2List = [{ tfbh: `${y - 2}29`, name: 'Y2 CANDIDATE', is_current: 1 }]

    // 1) 当年两条路径都失败 → Worker fallback 给 y-1；真正上一年又回退 y-2：必须保留 y-1 候选
    {
      const calls = []
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        if (u === directY) return failRes(60)
        if (u === workerY) return workerFallback(y1List, 120)
        if (u === directPrev) return failRes(300)
        if (u === workerPrev) return workerFallback(y2List, 180)
        throw new Error(`unexpected fetch ${u}`)
      }))
      try {
        const meta = {}
        const list = await fetchList(null, meta)
        expect(calls).toEqual([directY, workerY, directPrev, workerPrev])
        expect(list).toEqual(y1List)
        expect(meta).toMatchObject({
          year: y - 1, currentYearOk: false, via: 'worker', source: 'fallback', retryAfterS: 300,
        })
        const state = typhoonListState(meta, list, y)
        expect(state.source).toBe('history') // 往年即使 is_current===1 也不能算 live
        expect(state.current).toEqual(y1List)
        const copy = statusCopy(STATUS.SNAPSHOT, {
          module: 'typhoon', noActive: meta.currentYearOk === true,
        })
        expect(copy.headline).not.toContain('当前无活跃台风')
        expect(copy.detail).not.toContain('当前没有活跃台风')

        // 候选返回路径的最大 Retry-After 必须继续驱动自动刷新等待门控
        const NOW = 1_800_000_000_000
        const until = retryAfterUntil(NOW, meta.retryAfterS)
        expect(until).toBe(NOW + 300_000)
        expect(isRetryDeferred(NOW, until)).toBe(true)
        expect(isRetryDeferred(NOW + 299_999, until)).toBe(true)
        expect(isRetryDeferred(NOW + 300_000, until)).toBe(false)
      } finally {
        vi.unstubAllGlobals()
      }
    }

    // 2) 当年全部失败；仅有 y-1 Worker fallback 返回 y-2：meta.year 必须是 y-2，不能伪装成 y-1
    {
      const calls = []
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        if (u === directY) return failRes(900)
        if (u === workerY) return failRes(20)
        if (u === directPrev) return failRes(30)
        if (u === workerPrev) return workerFallback(y2List, 10)
        throw new Error(`unexpected fetch ${u}`)
      }))
      try {
        const meta = {}
        const list = await fetchList(null, meta)
        expect(calls).toEqual([directY, workerY, directPrev, workerPrev])
        expect(list).toEqual(y2List)
        expect(meta).toMatchObject({
          year: y - 2, currentYearOk: false, via: 'worker', source: 'fallback', retryAfterS: 900,
        })
        const state = typhoonListState(meta, list, y)
        expect(state.source).toBe('history')
        expect(state.current).toEqual(y2List)
      } finally {
        vi.unstubAllGlobals()
      }
    }

    // 3) 当年合法空数组已验证，上一年 Worker fallback 到前年：保留 currentYearOk=true 与真实 y-2
    {
      const calls = []
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = String(url)
        calls.push(u)
        if (u === directY) return jsonRes([])
        if (u === directPrev) return failRes()
        if (u === workerPrev) return workerFallback(y2List)
        throw new Error(`unexpected fetch ${u}`)
      }))
      try {
        const meta = {}
        const list = await fetchList(null, meta)
        expect(calls).toEqual([directY, directPrev, workerPrev])
        expect(list).toEqual(y2List)
        expect(meta).toMatchObject({
          year: y - 2, currentYearOk: true, via: 'worker', source: 'fallback',
        })
        const state = typhoonListState(meta, list, y)
        expect(state.source).toBe('history') // 回看往年记录不是 live
        expect(state.current).toEqual(y2List)
        // 当年确实已核实为空：允许 noActive 文案（无错误时）
        const copy = statusCopy(STATUS.SNAPSHOT, {
          module: 'typhoon', noActive: meta.currentYearOk === true,
        })
        expect(copy.headline).toContain('当前无活跃台风')
      } finally {
        vi.unstubAllGlobals()
      }
    }
  })

  it('来源口径：往年/未核实/当年空核实回看的 is_current===1 一律 history；直连往年 active 不误报无活跃', async () => {
    const y = new Date().getFullYear()
    const activeOf = (year) => [{ tfbh: `${year}31`, name: `ACTIVE ${year}`, is_current: 1 }]
    const live = typhoonListState({ year: y, currentYearOk: true }, activeOf(y), y)
    expect(live.source).toBe('live')
    expect(live.current).toEqual(activeOf(y))

    const cases = [
      ['往年 active 即使 currentYearOk true', { year: y - 1, currentYearOk: true }, activeOf(y - 1), 1],
      ['往年 active currentYearOk false', { year: y - 1, currentYearOk: false }, activeOf(y - 1), 1],
      ['当年 active 但 currentYearOk false', { year: y, currentYearOk: false }, activeOf(y), 1],
      ['当年 active 但缺少 currentYearOk', { year: y }, activeOf(y), 1],
      ['当年已核实为空，回看前年 active', { year: y - 2, currentYearOk: true }, activeOf(y - 2), 1],
      ['当年已核实但列表全部停编', { year: y, currentYearOk: true }, [{ tfbh: `${y}31`, is_current: 0 }], 0],
    ]
    for (const [label, meta, list, currentLen] of cases) {
      const state = typhoonListState(meta, list, y)
      expect(state.source, label).toBe('history')
      expect(state.current, label).toHaveLength(currentLen)
    }

    // 直连当年失败、直连上年返回 is_current===1：meta.year=y-1/currentYearOk=false → history，不误报无活跃
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = String(url)
      calls.push(u)
      if (u === `https://data.istrongcloud.com/v2/data/complex/${y}.json`) {
        return new Response('down', { status: 503 })
      }
      if (u === `https://data.istrongcloud.com/v2/data/complex/${y - 1}.json`) {
        return jsonRes(activeOf(y - 1))
      }
      return new Response('down', { status: 503 })
    }))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toEqual(activeOf(y - 1))
      expect(calls).toEqual([
        `https://data.istrongcloud.com/v2/data/complex/${y}.json`,
        `https://geopulse-api.guofeng.me/typhoon/list?year=${y}`,
        `https://data.istrongcloud.com/v2/data/complex/${y - 1}.json`,
      ])
      expect(meta).toMatchObject({ year: y - 1, currentYearOk: false, via: 'direct' })
      const state = typhoonListState(meta, list, y)
      expect(state.source).toBe('history')
      expect(state.current).toEqual(activeOf(y - 1))
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin).toMatchObject({ year: y - 1, currentYearOk: false })
      const copy = statusCopy(STATUS.SNAPSHOT, {
        module: 'typhoon', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.detail).not.toContain('当前没有活跃台风')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('刷新失败：typhoonErrorState 撤销 currentYearOk，随后 statusCopy 不得声称无活跃且保留错误/等待', () => {
    const now = 1_800_000_000_000
    const y = new Date().getFullYear()
    const prev = {
      typhoons: [{ id: `${y}31`, name: 'OLD TYPHOON' }],
      source: 'history',
      error: null,
      updatedAt: now - 5000,
      retryAfterS: null,
      origin: {
        via: 'direct', source: 'primary', cache: 'HIT', stale: false,
        staleAgeMs: null, year: y, currentYearOk: true,
      },
    }
    const message = '服务暂时不可用（HTTP 503）'
    const failed = typhoonErrorState(prev, message, 1800)
    expect(failed.typhoons).toBe(prev.typhoons)
    expect(failed.source).toBe('history')
    expect(failed.error).toBe(message)
    expect(failed.retryAfterS).toBe(1800)
    expect(failed.updatedAt).toBe(prev.updatedAt)
    expect(failed.origin).toEqual({ ...prev.origin, currentYearOk: false })
    expect(failed.origin.currentYearOk).toBe(false)

    const st = resolveDataStatus({
      snapshot: failed.source === 'history',
      error: failed.error,
      count: failed.typhoons.length,
      updatedAt: failed.updatedAt,
      now,
    })
    expect(st).toBe(STATUS.SNAPSHOT)
    const copy = statusCopy(st, {
      module: 'typhoon',
      noActive: failed.origin.currentYearOk === true,
      error: failed.error,
      retryAfterS: failed.retryAfterS,
      updatedAt: failed.updatedAt,
      now,
    })
    expect(copy.headline).toContain('历史快照')
    expect(copy.headline).not.toContain('当前无活跃台风')
    expect(copy.detail).not.toContain('当前没有活跃台风')
    expect(copy.detail).toContain('不是实时数据')
    expect(copy.detail).toContain(`刷新失败：${message}`)
    expect(copy.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(copy.detail.split(message).length - 1).toBe(1)

    const updating = statusCopy(STATUS.SNAPSHOT_UPDATING, {
      module: 'typhoon',
      noActive: failed.origin.currentYearOk === true,
      error: failed.error,
      retryAfterS: 45,
      updatedAt: failed.updatedAt,
      now,
    })
    expect(updating.headline).toContain('历史快照')
    expect(updating.headline).not.toContain('当前无活跃台风')
    expect(updating.headline).toContain('正在尝试获取更新数据')
    expect(updating.detail).not.toContain('当前没有活跃台风')
    expect(updating.detail).toContain(`上次刷新失败：${message}`)
    expect(updating.detail).toContain('上游要求等待约 45 秒后再试')
    expect(updating.detail.split(message).length - 1).toBe(1)

    // 首次失败/演示态：降级演示数据，不带 origin/currentYearOk，也没有无活跃声明
    const sample = typhoonErrorState({ typhoons: [], source: 'loading', origin: null }, message, 30)
    expect(sample.source).toBe('sample')
    expect(sample.typhoons).toHaveLength(1)
    expect(sample.origin).toBeUndefined()
    expect(sample.error).toBe(message)
    expect(sample.retryAfterS).toBe(30)
    // 已有真实数据但 origin 缺失时也不抛错，并补上 currentYearOk=false
    const noOrigin = typhoonErrorState({ ...prev, origin: null }, message, null)
    expect(noOrigin.origin.currentYearOk).toBe(false)
    expect(noOrigin.typhoons).toBe(prev.typhoons)
  })

  it('statusCopy noActive 严格门控：仅 typhoon + SNAPSHOT/UPDATING + true；刷新失败态保留 error/wait 且不误报无活跃', () => {
    for (const status of [STATUS.SNAPSHOT, STATUS.SNAPSHOT_UPDATING]) {
      for (const bad of [undefined, false, null, 0, 1, 'true', {}, []]) {
        const c = statusCopy(status, { module: 'typhoon', noActive: bad })
        expect(c.headline, `${status} ${String(bad)}`).not.toContain('当前无活跃台风')
        expect(c.detail, `${status} ${String(bad)}`).not.toContain('当前没有活跃台风')
      }
      for (const mod of ['quake', 'flight', 'satellite', 'ship', null, undefined]) {
        const c = statusCopy(status, { module: mod, noActive: true })
        expect(c.headline, `${status} ${String(mod)}`).not.toContain('当前无活跃台风')
        expect(c.detail, `${status} ${String(mod)}`).not.toContain('当前没有活跃台风')
      }
      const ok = statusCopy(status, { module: 'typhoon', noActive: true })
      expect(ok.badge).toBe('历史快照')
      expect(ok.headline).toContain('当前无活跃台风')
      expect(ok.detail).toContain('当前没有活跃台风')
      expect(ok.detail).toContain('不是实时数据')
      const stripped = `${ok.headline}${ok.detail}`.replace(/非实时/g, '').replace(/不是实时数据/g, '')
      expect(stripped).not.toContain('实时')
    }

    const err = '服务暂时不可用（HTTP 503）'
    // 修复后的真实契约：刷新失败由 typhoonErrorState 撤销 currentYearOk，App 推导的 noActive=false；
    // 不再用「noActive:true + error」的相互矛盾输入固化“出错仍显示无活跃”的旧行为。
    const failedState = typhoonErrorState({
      typhoons: [{ id: '202631' }],
      source: 'history',
      error: null,
      updatedAt: 123,
      retryAfterS: null,
      origin: { via: 'worker', source: 'fallback', year: 2025, currentYearOk: true },
    }, err, 1800)
    expect(failedState.origin.currentYearOk).toBe(false)
    const noActiveAfterError = failedState.origin.currentYearOk === true
    expect(noActiveAfterError).toBe(false)

    const snap = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: noActiveAfterError, error: failedState.error,
      retryAfterS: failedState.retryAfterS, updatedAt: failedState.updatedAt,
    })
    expect(snap.headline).toContain('历史快照')
    expect(snap.headline).not.toContain('当前无活跃台风')
    expect(snap.detail).not.toContain('当前没有活跃台风')
    expect(snap.detail).toContain(`刷新失败：${err}`)
    expect(snap.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(snap.detail.split(err).length - 1).toBe(1)
    expect(`${snap.headline}${snap.detail}`).not.toMatch(/Retry-After|X-Cache/i)

    const updating = statusCopy(STATUS.SNAPSHOT_UPDATING, {
      module: 'typhoon', noActive: noActiveAfterError, error: failedState.error,
      retryAfterS: 45, updatedAt: failedState.updatedAt,
    })
    expect(updating.headline).toContain('历史快照')
    expect(updating.headline).not.toContain('当前无活跃台风')
    expect(updating.headline).toContain('正在尝试获取更新数据')
    expect(updating.detail).not.toContain('当前没有活跃台风')
    expect(updating.detail).toContain(`上次刷新失败：${err}`)
    expect(updating.detail).toContain('上游要求等待约 45 秒后再试')
    expect(updating.detail.split(err).length - 1).toBe(1)

    const badWait = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: noActiveAfterError, error: failedState.error, retryAfterS: 0,
    })
    expect(badWait.detail).toContain(`刷新失败：${err}`)
    expect(badWait.detail).not.toContain('上游要求等待')

    const overridden = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: noActiveAfterError, error: failedState.error, retryAfterS: 30, detail: '自定义细节',
    })
    expect(overridden.headline).not.toContain('当前无活跃台风')
    expect(overridden.detail).toBe('自定义细节')

    const other = statusCopy(STATUS.SNAPSHOT, {
      module: 'quake', noActive: true, error: err, retryAfterS: 1800,
    })
    expect(other.headline).toBe('历史快照（非实时）')
    expect(other.detail).toContain('当前展示的是历史记录，不是实时数据')
    expect(other.detail).toContain(`刷新失败：${err}`)
    expect(other.detail).toContain('上游要求等待约 30 分钟后再试')
  })
})
