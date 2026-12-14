// 前端修复项回归：纯逻辑 / 图层 / 路由 / 契约守卫。
// 运行时不依赖浏览器；无法在 node 中驱动的 effect 与 DOM 行为用 SSR 测试
//（frontend-remediation-dom.test.jsx）或源码接线守卫锁定，不把静态守卫当作浏览器通过。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalize, resolveFlightTiming } from '../src/hooks/useFlights.js'
import { FRONTEND_TIMEOUTS, isRetryDeferred, retryAfterUntil } from '../src/hooks/timeouts.js'
import { fetchList, fetchFirst, buildTyphoonOrigin, typhoonListState, typhoonErrorState } from '../src/hooks/useTyphoons.js'
import { createShipStream, SHIP_CONNECT_TIMEOUT_MS } from '../src/hooks/useShips.js'
import {
  UPSTREAM, flightsWorstCaseMs, typhoonListWorstCaseMs, typhoonDetailWorstCaseMs,
  satcatWorstCaseMs, tleWorstCaseMs,
} from '../worker/worker.js'
import { TLE_POLICY } from '../src/hooks/tleStats.js'
import { parseRetryAfter, readWorkerHeaders, NO_STORE } from '../src/utils/responseHeaders.js'
import {
  flightSourceText, typhoonOriginText, retryAfterText, describeTleReasons, tleStatusCopy,
  reconcileSelection, statusCopy,
} from '../src/utils/interaction.js'
import {
  shipRetryDelayMs, SHIP_RETRY_INITIAL_MS, SHIP_RETRY_FACTOR, SHIP_RETRY_LIMIT, SHIP_RETRY_MAX_MS,
} from '../src/hooks/shipBackoff.js'
import { PORTS, SHIP_TYPE_SIZES } from '../src/data/shipData.js'
import { inLabelViewport, portLabelData, portMarkerData, buildShipLayers } from '../src/layers/shipLayers.js'
import {
  normalizeLongitude, shortestLonDelta, unwrapLongitude, continuousLonRange, cityImpact,
} from '../src/utils/geo.js'
import { normalizeQuakes } from '../src/hooks/useEarthquakes.js'
import { COPY, timeAgo } from '../src/copy.js'
import {
  buildSatelliteLayers, resetSatelliteLayerCache,
  SAT_RADIUS_MIN_PIXELS, SAT_RADIUS_MAX_PIXELS,
} from '../src/layers/satelliteLayers.js'
import { GROUP_RADIUS_PX } from '../src/layers/satelliteGroups.js'
import { buildQuakeLayers } from '../src/layers/quakeLayers.js'
import { buildTyphoonLayers } from '../src/layers/typhoonLayers.js'
import { buildFlightLayers } from '../src/layers/flightLayers.js'
import { altSize } from '../src/utils/scales.js'
import {
  getHeatmapLayerState, setHeatmapLayerState, subscribeHeatmapLayerState, resetHeatmapState,
} from '../src/layers/heatmapState.js'
import { createTleLoader } from '../src/hooks/tleLoader.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

const here = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(path.join(here, rel), 'utf8')
const appSrc = read('src/App.jsx')
const stylesSrc = read('src/styles.css')
const tokensSrc = read('src/styles/tokens.css')

const catalog = (baseMs, count = 40) =>
  buildCatalog(bulkRecords({ count, baseMs, spreadMs: HOUR }))

const metaJson = (records) => JSON.stringify({
  schema: 1, source: 'celestrak', status: 'fresh', records,
  referenceEpochMs: NOW - HOUR, degraded: false, degradedReasons: [],
})

const makeLoader = (routes, { now = () => NOW, minRecords = 10 } = {}) => {
  const calls = []
  const fetchText = async (url, opts = {}) => {
    calls.push({ url, opts })
    const route = routes[url]
    if (!route) throw new Error(`404 ${url}`)
    if (route.error) {
      const e = new Error(route.error)
      if (route.code != null) e.code = route.code
      if (route.retryAfterS != null) e.retryAfterS = route.retryAfterS
      throw e
    }
    if (route.delay) await new Promise((r) => setTimeout(r, route.delay))
    if (opts.signal?.aborted) throw new Error('aborted')
    return { text: route.text, status: 200 }
  }
  const loader = createTleLoader({
    fetchText,
    parse: (t, o) => parseTLE(t, o),
    now,
    policy: TLE_POLICY,
    minRecords,
    urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
  })
  return { loader, calls }
}

// ── A-01 航班位置年龄必须把 Worker 边缘缓存停留算进去 ─────────────────
describe('A-01 航班缓存年龄', () => {
  const fetchedAt = 1_700_000_000_000
  const ac = (seenPos) => ({
    hex: 'abc123', flight: 'CA123', r: 'B-1234', t: 'A320', lat: 40, lon: 116,
    alt_baro: 30000, gs: 450, track: 90, baro_rate: 1000, squawk: '1200', seen_pos: seenPos,
  })

  it('seen_pos + 缓存停留 ≤180s 保留，>180s 丢弃（边界 170+10 保留 / 170+10.1 丢弃）', () => {
    const keep = normalize({ ac: [ac(170)] }, fetchedAt, 10_000)
    expect(keep).toHaveLength(1)
    expect(keep[0].posAgeS).toBe(180)
    const drop = normalize({ ac: [ac(170)] }, fetchedAt, 10_100)
    expect(drop).toHaveLength(0)
    // 原始 seen_pos 只有 30s，但命中 180s 边缘缓存 → 实际 210s，不得放行
    expect(normalize({ ac: [ac(30)] }, fetchedAt, 180_000)).toHaveLength(0)
    // 恰好 180s 边界仍保留
    expect(normalize({ ac: [ac(30)] }, fetchedAt, 150_000)).toHaveLength(1)
  })

  it('缓存年龄非有限/负数按 0 处理，不制造 NaN 或负年龄', () => {
    for (const bad of [-5000, NaN, Infinity, undefined, 'oops']) {
      const out = normalize({ ac: [ac(170)] }, fetchedAt, bad)
      expect(out, String(bad)).toHaveLength(1)
      expect(out[0].posAgeS).toBe(170)
    }
  })

  it('time 与服务端抓取时刻一致：fetchedAt - seen_pos，不叠加缓存停留', () => {
    const [f] = normalize({ ac: [ac(30)] }, fetchedAt, 60_000)
    expect(f.time).toBe(fetchedAt - 30_000)
    expect(f.posAgeS).toBe(90)
  })

  it('resolveFlightTiming：本机时钟慢 600s 时用 data.now + X-Cache-Age，seen_pos=30s 因 210s>180s 被丢弃', () => {
    const realNow = 1_700_000_000_000
    const localNow = realNow - 600_000 // 本机时钟慢 10 分钟
    const dataNow = realNow - 180_000 // 服务端抓取于 180s 前，serverNow > localNow
    expect(dataNow).toBeGreaterThan(localNow)
    const { fetchedAt, cacheAgeMs } = resolveFlightTiming(dataNow, localNow, 180_000)
    expect(fetchedAt).toBe(dataNow) // 不再 Math.min 钳到 localNow
    expect(cacheAgeMs).toBe(180_000)
    expect(normalize({ ac: [ac(30)] }, fetchedAt, cacheAgeMs)).toHaveLength(0)
    // 恰好 180s 边界仍保留（0 + 180 = 180）
    expect(normalize({ ac: [ac(0)] }, fetchedAt, cacheAgeMs)).toHaveLength(1)
  })

  it('resolveFlightTiming：正常时钟 / 响应头缺失回退本地时钟差值，不产生负年龄', () => {
    const localNow = 1_700_000_010_000
    expect(resolveFlightTiming(localNow - 10_000, localNow, 180_000))
      .toEqual({ fetchedAt: localNow - 10_000, cacheAgeMs: 180_000 })
    expect(resolveFlightTiming(localNow - 10_000, localNow, null))
      .toEqual({ fetchedAt: localNow - 10_000, cacheAgeMs: 10_000 })
    expect(resolveFlightTiming(null, localNow, null))
      .toEqual({ fetchedAt: localNow, cacheAgeMs: 0 })
    expect(resolveFlightTiming(localNow + 5_000, localNow, null).cacheAgeMs).toBe(0)
    // 非法头回退本地差值；负数按 0 处理
    expect(resolveFlightTiming(localNow - 10_000, localNow, 'oops').cacheAgeMs).toBe(10_000)
    expect(resolveFlightTiming(localNow - 10_000, localNow, -500).cacheAgeMs).toBe(0)
  })

  it('useFlights 在 normalize 前读取响应头并消费 X-Cache-Age，不残留未消费的 Retry-After', () => {
    const src = read('src/hooks/useFlights.js')
    expect(src).not.toMatch(/Math\.min\(serverNow, localNow\)/)
    const headersAt = src.indexOf('const signals = readWorkerHeaders(r.headers)')
    const normalizeAt = src.indexOf('normalize(data, fetchedAt, cacheAgeMs)')
    expect(headersAt).toBeGreaterThan(-1)
    expect(normalizeAt).toBeGreaterThan(headersAt)
    expect(src).toMatch(/resolveFlightTiming\(data\?\.now, localNow, signals\.cacheAgeMs\)/)
    expect(src).not.toMatch(/signals\.retryAfterS/)
    expect(src).not.toMatch(/retryAfterS:/)
  })
})

// ── A-04 台风数据到达不得重置其他模块镜头 ─────────────────────────────
describe('A-04 模式镜头与台风数据 effect 拆分', () => {
  it('模式镜头 effect 只依赖 mode', () => {
    expect(appSrc).toMatch(/useEffect\(\(\) => \{\s*flyToMode\(mode\)\s*\}, \[mode\]\)/)
    // 不能再有依赖 typhoon?.id 的 flyToMode effect
    expect(appSrc).not.toMatch(/flyToMode\([^)]*\)\s*\}, \[[^\]]*typhoon/)
  })

  it('台风数据到达用 previous-id ref 守卫且仅在台风模块内 fitBounds', () => {
    const start = appSrc.indexOf('const prevTyphoonIdRef')
    expect(start).toBeGreaterThan(-1)
    const block = appSrc.slice(start, start + 700)
    expect(block).toMatch(/const prevTyphoonIdRef = useRef\(null\)/)
    expect(block).toMatch(/if \(mode !== 'typhoon' \|\| !typhoon \|\| id === prev\) return/)
    expect(block).toMatch(/prevTyphoonIdRef\.current = id/)
    expect(block).toMatch(/fitTyphoonBounds\(typhoon\)/)
    expect(block).toMatch(/\}, \[mode, typhoon\?\.id, fitTyphoonBounds\]\)/)
  })
})

// ── A-07 卫星手动强制刷新绕过本地/浏览器/Worker 缓存 ───────────────────
describe('A-07 TLE 强制刷新', () => {
  it('本地新鲜时普通加载不回源；force 跳过快路径，所有请求带 cache:no-store 并取到更新纪元', async () => {
    const routes = {
      '/data/active.tle': { text: catalog(NOW - HOUR) },
      'https://api/tle': { text: buildCatalog(bulkRecords({ count: 40, baseMs: NOW - 10 * 60e3, spreadMs: HOUR, satnumStart: 20000 })) },
      '/data/tle-meta.json': { text: metaJson(40) },
    }
    const { loader, calls } = makeLoader(routes)
    const first = await loader.load()
    expect(first.source).toBe('local')
    expect(calls.some((c) => c.url === 'https://api/tle')).toBe(false)
    expect(first.sourceNotes).toContain('worker-not-needed')

    calls.length = 0
    const forced = await loader.load({ force: true })
    expect(forced.source).toBe('worker')
    expect(forced.referenceEpochMs).toBeGreaterThan(first.referenceEpochMs)
    const round = calls.map((c) => c.url)
    expect(round).toContain('https://api/tle')
    expect(round).toContain('/data/tle-meta.json')
    for (const c of calls) expect(c.opts.cache, c.url).toBe(NO_STORE)
    expect(NO_STORE).toBe('no-store')
  })

  it('首次加载就 force：本地、Worker、元数据请求全部 no-store', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR) },
      'https://api/tle': { text: catalog(NOW - 10 * 60e3) },
      '/data/tle-meta.json': { text: metaJson(40) },
    })
    const r = await loader.load({ force: true })
    expect(r.source).toBe('worker')
    expect(calls.map((c) => c.url).sort()).toEqual(['/data/active.tle', '/data/tle-meta.json', 'https://api/tle'].sort())
    for (const c of calls) expect(c.opts.cache, c.url).toBe('no-store')
  })

  it('普通加载（非 force）不传 no-store，允许浏览器正常缓存', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 3 * DAY) },
      'https://api/tle': { text: catalog(NOW - 10 * 60e3) },
      '/data/tle-meta.json': { text: metaJson(40) },
    })
    await loader.load()
    expect(calls.length).toBeGreaterThanOrEqual(2)
    for (const c of calls) expect(c.opts.cache ?? null).toBeNull()
  })

  it('force 触发的 Worker 失败不退回比当前展示更旧的本地快照', async () => {
    let fail = false
    const calls = []
    const loader = createTleLoader({
      fetchText: async (url, opts = {}) => {
        calls.push({ url, opts })
        if (url === '/data/active.tle') return { text: catalog(NOW - 2 * DAY), status: 200 }
        if (url === 'https://api/tle') {
          if (fail) throw new Error('502')
          return { text: catalog(NOW - 10 * 60e3), status: 200 }
        }
        if (url === '/data/tle-meta.json') return { text: metaJson(40), status: 200 }
        throw new Error(`404 ${url}`)
      },
      parse: (t, o) => parseTLE(t, o),
      now: () => NOW,
      policy: TLE_POLICY,
      minRecords: 10,
      urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
    })
    const b = await loader.load({ force: true })
    expect(b.source).toBe('worker')
    fail = true
    const failed = await loader.load({ force: true })
    expect(failed.ok).toBe(true)
    expect(failed.source).toBe('worker')
    expect(failed.referenceEpochMs).toBe(b.referenceEpochMs)
    expect(failed.sourceNotes).toContain('worker-failed')
  })
})

// ── A-10 AIS 客户端：错误帧/非法帧不得刷新存活，连续失败切演示 ──────────
describe('A-10 AIS 客户端错误帧与演示回退（接线守卫）', () => {
  const ships = read('src/hooks/useShips.js')

  it('onmessage 先拒绝 error 帧与结构不完整帧，再校验 MMSI 与坐标，最后才刷新 watchdog/标记 live', () => {
    const start = ships.indexOf('ws.onmessage = async (e) => {')
    expect(start).toBeGreaterThan(-1)
    const end = ships.indexOf('ws.onerror', start)
    const block = ships.slice(start, end)
    const errCheck = block.indexOf('if (msg?.error != null || body?.error != null) return')
    const typeCheck = block.indexOf("if (!type || !body || typeof body !== 'object') return")
    const userCheck = block.indexOf('!isValidUserId(pr.UserID)')
    const coordCheck = block.indexOf('Math.abs(pr.Latitude) > 90 || Math.abs(pr.Longitude) > 180')
    const zeroCheck = block.indexOf('pr.Latitude === 0 && pr.Longitude === 0')
    const callIndex = (re) => {
      const m = re.exec(block)
      return m ? m.index : -1
    }
    const firstArm = callIndex(/\n\s+armWatchdog\(\)/)
    const firstMark = callIndex(/\n\s+markLive\(\)/)
    for (const [name, idx] of [['error', errCheck], ['type', typeCheck], ['user', userCheck], ['coord', coordCheck], ['zero', zeroCheck], ['arm', firstArm], ['mark', firstMark]]) {
      expect(idx, `${name} 检查缺失`).toBeGreaterThan(-1)
    }
    expect(errCheck).toBeLessThan(firstArm)
    expect(typeCheck).toBeLessThan(firstArm)
    expect(userCheck).toBeLessThan(firstArm)
    expect(coordCheck).toBeLessThan(firstArm)
    expect(zeroCheck).toBeLessThan(firstArm)
    expect(firstArm).toBeLessThanOrEqual(firstMark)
    expect(ships).toContain("const isValidUserId = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0")
    // 三个有效分支（位置 / ShipStaticData / StaticDataReport）各自校验后才 arm + markLive
    expect(block.match(/\n\s+armWatchdog\(\)/g)?.length).toBe(3)
    expect(block.match(/\n\s+markLive\(\)/g)?.length).toBe(3)
    // 整个 message handler 在 try/catch 内：解析异常不抛出、不标记 live
    expect(block).toMatch(/ws\.onmessage = async \(e\) => \{\s*try \{/)
    expect(block).toMatch(/\} catch \{ \/\* 单条消息解析失败忽略 \*\/ \}/)
  })

  it('握手 onopen 只 arm watchdog，不清零重连计数；markLive 只在有效消息后重置 retry', () => {
    const openStart = ships.indexOf('ws.onopen = () => {')
    const openEnd = ships.indexOf('let gotData = false', openStart)
    expect(openStart).toBeGreaterThan(-1)
    const openBlock = ships.slice(openStart, openEnd)
    expect(openBlock).toMatch(/armWatchdog\(\)/)
    expect(openBlock).not.toMatch(/markLive\(\)|retryRef\.current = 0/)
    const markStart = ships.indexOf('const markLive = () => {')
    const markBlock = ships.slice(markStart, markStart + 260)
    expect(markBlock).toMatch(/retryRef\.current = 0/)
    expect(markBlock).toMatch(/setMode\('live'\)/)
  })

  it('断线重连：首次 3s、×1.5、22.8s 上限；超过 6 次失败立即切演示数据并给出原因', () => {
    const start = ships.indexOf('ws.onclose = () => {')
    expect(start).toBeGreaterThan(-1)
    const block = ships.slice(start, start + 1100)
    expect(block).toMatch(/retryRef\.current\+\+/)
    expect(block).toMatch(/const delay = shipRetryDelayMs\(retryRef\.current\)/)
    expect(block).toMatch(/if \(retryRef\.current > SHIP_RETRY_LIMIT\)/)
    expect(block).toMatch(/setError\(COPY\.ship\.degraded\.demo\(COPY\.ship\.degraded\.reasons\.retries\)\)/)
    expect(block).toMatch(/initDemo\(\)/)
    expect(block).toMatch(/setError\(COPY\.ship\.error\.reconnecting\(\{ seconds: Math\.round\(delay \/ 1000\)/)
    const demoIdx = block.indexOf('initDemo()')
    const reconnectIdx = block.indexOf('ctrl.retryTimer = setTimeout(connect, delay)')
    expect(demoIdx).toBeGreaterThan(-1)
    expect(reconnectIdx).toBeGreaterThan(demoIdx)
  })

  it('演示回退文案含原因与重新连接入口；UNSUPPORTED WebSocket 也走同一兜底', () => {
    const msg = COPY.ship.degraded.demo(COPY.ship.degraded.reasons.retries)
    expect(msg).toContain('连续多次重连失败')
    expect(msg).toContain('当前显示演示数据')
    expect(msg).toContain('重新连接')
    expect(ships).toMatch(/catch \(e\) \{[\s\S]{0,260}setError\(COPY\.ship\.degraded\.demo\(COPY\.ship\.degraded\.reasons\.unsupported\)\)[\s\S]{0,80}initDemo\(\)/)
    expect(ships).toMatch(/const markLive = \(\) => \{\s*if \(gotData\) return/)
  })
})

// ── 船舶浏览器握手超时：静态守卫 + 假 WebSocket 可执行状态机 ─────────────
describe('船舶浏览器握手超时（A-10 补充）', () => {
  const ships = read('src/hooks/useShips.js')

  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    static instances = []

    constructor(url) {
      this.url = url
      this.readyState = FakeWebSocket.CONNECTING
      this.closeCalls = 0
      this.sent = []
      FakeWebSocket.instances.push(this)
    }

    close() {
      this.closeCalls++
      this.readyState = FakeWebSocket.CLOSED
    }

    send(data) {
      this.sent.push(data)
    }
  }

  const makeHarness = (WebSocketImpl, connectTimeoutMs = SHIP_CONNECT_TIMEOUT_MS, { passSetShips = true } = {}) => {
    const state = { modes: [], errors: [], demos: 0, viewports: 0, ships: [] }
    const shipsRef = { current: new Map() }
    const pendingStaticRef = { current: new Map() }
    const wsRef = { current: null }
    const controller = createShipStream({
      shipsRef,
      pendingStaticRef,
      wsRef,
      rememberStatic: (mmsi, st) => pendingStaticRef.current.set(mmsi, {
        ...(pendingStaticRef.current.get(mmsi) || {}), ...st,
      }),
      sendViewport: () => { state.viewports++ },
      initDemo: () => { state.demos++ },
      setMode: (m) => state.modes.push(m),
      setError: (e) => state.errors.push(e),
      ...(passSetShips ? { setShips: (next) => { state.ships = next } } : {}),
      WebSocketImpl,
      connectTimeoutMs,
    })
    return {
      controller, state, shipsRef, pendingStaticRef, wsRef,
      errors: () => state.errors.filter(Boolean),
    }
  }

  const validPosition = (mmsi = 123456789) => JSON.stringify({
    MessageType: 'PositionReport',
    Message: { PositionReport: { UserID: mmsi, Latitude: 20, Longitude: 120, Cog: 90, Sog: 12 } },
    MetaData: { ShipName: 'TEST VESSEL' },
  })

  afterEach(() => {
    vi.useRealTimers()
    FakeWebSocket.instances = []
  })

  it('握手超时常量集中导出且 sources 登记一致', () => {
    expect(SHIP_CONNECT_TIMEOUT_MS).toBe(10000)
    expect(ships).toMatch(/export const SHIP_CONNECT_TIMEOUT_MS = 10000/)
    const sources = read('src/content/sources.js')
    expect(sources).toContain('浏览器握手超时')
    expect(sources).toMatch(/value: 10000[\s\S]{0,120}code: 'SHIP_CONNECT_TIMEOUT_MS = 10000'/)
    // 接线：connect 创建 socket 后启动 handler 内部的 connectTimer；open/close/refresh/stop 清理
    expect(ships).toMatch(/ctrl\.connectTimer = setTimeout\(\(\) => \{/)
    expect(ships).toMatch(/ws\.onopen = \(\) => \{[\s\S]{0,360}?clearTimeout\(ctrl\.connectTimer\)/)
    expect(ships).toMatch(/ws\.onclose = \(\) => \{[\s\S]{0,360}?clearTimeout\(ctrl\.connectTimer\)/)
    expect(ships).toMatch(/const refresh = \(\) => \{[\s\S]{0,200}?clearTimeout\(ctrl\.connectTimer\)/)
    expect(ships).toMatch(/const stop = \(\) => \{[\s\S]{0,260}?clearTimeout\(ctrl\.connectTimer\)/)
  })

  it('CONNECTING 超过 10s：关闭 socket 并可靠进入重连，不双重递增/schedule，文案不含“30 秒内未收到数据”', () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    expect(FakeWebSocket.instances).toHaveLength(1)
    const ws1 = FakeWebSocket.instances[0]
    expect(ws1.url).toBe('wss://geopulse-api.guofeng.me/ais')
    expect(h.controller.ctrl.connectTimer).not.toBeNull()
    expect(h.state.modes).toContain('connecting')

    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS - 1)
    expect(ws1.closeCalls).toBe(0)
    expect(h.errors()).toHaveLength(0)

    vi.advanceTimersByTime(1)
    expect(ws1.closeCalls).toBe(1)
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(h.controller.retryRef.current).toBe(1)
    const errs = h.errors()
    expect(errs).toHaveLength(1)
    expect(errs[0]).toContain('AIS 实时流连接中断')
    expect(errs[0]).toContain('将在 3 秒后重连（第 1 次）')
    expect(errs[0]).not.toContain('30 秒内未收到数据')
    expect(h.state.modes).not.toContain('live')

    // 真实 close 事件晚到/重复触发：不产生第二次 retry/error/schedule
    ws1.readyState = FakeWebSocket.CLOSED
    ws1.onclose()
    ws1.onclose()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()).toHaveLength(1)

    vi.advanceTimersByTime(2999)
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(h.state.modes).not.toContain('live')
  })

  it('onopen 清理握手 timer 且只 arm 30s 无消息 watchdog，不清零重连计数；有效消息才 live 并重置 retry', async () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    const ws1 = FakeWebSocket.instances[0]
    ws1.readyState = FakeWebSocket.OPEN
    ws1.onopen()
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(h.controller.ctrl.msgTimer).not.toBeNull()
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.state.modes).not.toContain('live')

    // 握手 timer 已清理：超过 10s 不会关闭 socket
    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS)
    expect(ws1.closeCalls).toBe(0)
    // 既有 30s 无消息 watchdog 仍按原时序触发
    vi.advanceTimersByTime(30000 - SHIP_CONNECT_TIMEOUT_MS)
    expect(ws1.closeCalls).toBe(1)
    ws1.readyState = FakeWebSocket.CLOSED
    ws1.onclose()
    expect(h.errors()[0]).toContain('30 秒内未收到数据')
    expect(h.errors()[0]).toContain('第 1 次')

    // 重连后 onopen 不得清零 retry：再次断开应是第 2 次
    vi.advanceTimersByTime(3000)
    expect(FakeWebSocket.instances).toHaveLength(2)
    const ws2 = FakeWebSocket.instances[1]
    ws2.readyState = FakeWebSocket.OPEN
    ws2.onopen()
    expect(h.controller.retryRef.current).toBe(1)
    ws2.readyState = FakeWebSocket.CLOSED
    ws2.onclose()
    expect(h.errors().at(-1)).toContain('第 2 次')

    // 无效帧不 markLive/不重置 retry；有效位置消息才 live
    vi.advanceTimersByTime(4500)
    const ws3 = FakeWebSocket.instances[2]
    ws3.readyState = FakeWebSocket.OPEN
    ws3.onopen()
    await ws3.onmessage({ data: JSON.stringify({ error: 'upstream error' }) })
    expect(h.state.modes).not.toContain('live')
    expect(h.controller.retryRef.current).toBe(2)
    await ws3.onmessage({ data: validPosition() })
    expect(h.state.modes.filter((m) => m === 'live')).toHaveLength(1)
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.shipsRef.current.size).toBe(1)
    ws3.readyState = FakeWebSocket.CLOSED
    ws3.onclose()
    expect(h.errors().at(-1)).toContain('第 1 次')
  })

  it('手动 refresh 清理握手 timer 并重连；旧 socket 迟到事件不影响新连接/新 timer', async () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    const ws1 = FakeWebSocket.instances[0]
    h.controller.refresh()
    expect(h.controller.ctrl.connectTimer).toBeNull()
    expect(ws1.closeCalls).toBe(1)
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()[0]).toContain('第 1 次')

    vi.advanceTimersByTime(3000)
    expect(FakeWebSocket.instances).toHaveLength(2)
    const ws2 = FakeWebSocket.instances[1]
    const timer2 = h.controller.ctrl.connectTimer
    expect(timer2).not.toBeNull()

    // 旧 socket 迟到的 open/close/有效消息都应被忽略
    ws1.readyState = FakeWebSocket.OPEN
    ws1.onopen()
    ws1.readyState = FakeWebSocket.CLOSED
    ws1.onclose()
    await ws1.onmessage({ data: validPosition(999) })
    expect(h.controller.ctrl.ws).toBe(ws2)
    expect(h.controller.ctrl.connectTimer).toBe(timer2)
    expect(h.controller.ctrl.msgTimer).toBeNull()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.state.modes).not.toContain('live')
    expect(h.shipsRef.current.size).toBe(0)

    // 新 timer 仍按 ws2 创建后的 10s 触发
    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS - 1)
    expect(ws2.closeCalls).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ws2.closeCalls).toBe(1)
    expect(h.controller.retryRef.current).toBe(2)
  })

  it('卸载/StrictMode cleanup 清理握手 timer；旧 controller 的 socket 迟到事件不影响新连接', async () => {
    vi.useFakeTimers()
    const h1 = makeHarness(FakeWebSocket)
    h1.controller.start()
    const ws1 = FakeWebSocket.instances[0]
    expect(h1.controller.ctrl.connectTimer).not.toBeNull()
    h1.controller.stop()
    expect(h1.controller.ctrl.connectTimer).toBeNull()
    expect(ws1.closeCalls).toBe(1)

    const h2 = makeHarness(FakeWebSocket)
    h2.controller.start()
    const ws2 = FakeWebSocket.instances[1]
    const timer2 = h2.controller.ctrl.connectTimer
    expect(timer2).not.toBeNull()

    ws1.readyState = FakeWebSocket.OPEN
    ws1.onopen()
    ws1.readyState = FakeWebSocket.CLOSED
    ws1.onclose()
    await ws1.onmessage({ data: validPosition() })
    expect(h2.controller.ctrl.ws).toBe(ws2)
    expect(h2.controller.ctrl.connectTimer).toBe(timer2)
    expect(h2.controller.ctrl.msgTimer).toBeNull()
    expect(h2.controller.retryRef.current).toBe(0)
    expect(h2.state.modes).not.toContain('live')
    expect(h1.controller.retryRef.current).toBe(0)
    expect(h1.errors()).toHaveLength(0)

    vi.advanceTimersByTime(SHIP_CONNECT_TIMEOUT_MS)
    expect(ws1.closeCalls).toBe(1)
    expect(ws2.closeCalls).toBe(1)
    expect(h2.controller.retryRef.current).toBe(1)
  })

  it('演示数据 → 首个有效帧进入 live 时立即同步 ships 状态，不残留演示船（无 setShips 时兼容）', async () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    // 模拟 initDemo 后处于演示模式：ref 与 React state 都有演示船
    const demoShip = { id: '900000001', mmsi: 900000001, name: 'DEMO A', live: false, coord: [120, 20] }
    h.shipsRef.current = new Map([[demoShip.id, demoShip]])
    h.state.ships = [demoShip]
    h.controller.start()
    const ws = FakeWebSocket.instances[0]

    ws.readyState = FakeWebSocket.OPEN
    ws.onopen()
    // 未收到有效帧前不得进入 live
    expect(h.state.modes).not.toContain('live')
    // onopen 清掉 demo ref，但在此之前 React 状态可能仍保留旧演示船（由首帧同步清理）
    expect(h.shipsRef.current.size).toBe(0)

    await ws.onmessage({ data: validPosition(777) })
    expect(h.state.modes).toContain('live')
    expect(h.controller.retryRef.current).toBe(0)
    expect(h.state.ships.map((s) => s.id)).toEqual(['777'])
    expect(h.state.ships.some((s) => s.id === '900000001')).toBe(false)
    expect(h.state.ships.every((s) => s.live === true)).toBe(true)

    // 旧调用方不传 setShips 也不得抛错
    const hNoSetter = makeHarness(FakeWebSocket, SHIP_CONNECT_TIMEOUT_MS, { passSetShips: false })
    hNoSetter.shipsRef.current = new Map([[demoShip.id, demoShip]])
    hNoSetter.controller.start()
    const ws2 = FakeWebSocket.instances.at(-1)
    ws2.readyState = FakeWebSocket.OPEN
    ws2.onopen()
    await expect(ws2.onmessage({ data: validPosition(778) })).resolves.toBeUndefined()
    expect(hNoSetter.state.modes).toContain('live')
  })

  it('UserID 仅接受有限正数 number：拒绝 true/[123]/"123"/NaN 等异常值且不 arm/markLive', async () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    const ws = FakeWebSocket.instances[0]
    ws.readyState = FakeWebSocket.OPEN
    ws.onopen()
    const badIds = [true, [123], '123', 0, -1, NaN, Infinity, { toString: null }, null]
    for (const bad of badIds) {
      const pos = JSON.parse(validPosition(123))
      pos.Message.PositionReport.UserID = bad
      await ws.onmessage({ data: JSON.stringify(pos) })
      const sd = { MessageType: 'ShipStaticData', Message: { ShipStaticData: { UserID: bad, Name: 'BAD' } } }
      await ws.onmessage({ data: JSON.stringify(sd) })
      const sdr = { MessageType: 'StaticDataReport', Message: { StaticDataReport: { UserID: bad, ReportA: { Name: 'BAD' } } } }
      await ws.onmessage({ data: JSON.stringify(sdr) })
    }
    expect(h.shipsRef.current.size).toBe(0)
    expect(h.pendingStaticRef.current.size).toBe(0)
    expect(h.state.modes).not.toContain('live')
    expect(h.controller.retryRef.current).toBe(0)
    // 仍可被有效数字 UserID 激活
    await ws.onmessage({ data: validPosition(777) })
    expect(h.shipsRef.current.has('777')).toBe(true)
    expect(h.state.modes).toContain('live')
  })

  it('30s 无消息 watchdog 不依赖浏览器派发 close 事件：直接幂等收尾，不双重重连/不重复定时', () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    const ws = FakeWebSocket.instances[0]
    ws.readyState = FakeWebSocket.OPEN
    ws.onopen()
    // 注意: FakeWebSocket.close() 不触发 onclose，模拟 close 事件未派发/被挂起
    vi.advanceTimersByTime(30000)
    expect(ws.closeCalls).toBe(1)
    expect(h.controller.ctrl.msgTimer).toBeNull()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.state.modes).not.toContain('live')
    const errs = h.errors()
    expect(errs).toHaveLength(1)
    expect(errs[0]).toContain('30 秒内未收到数据')
    expect(errs[0]).toContain('第 1 次')
    expect(h.controller.ctrl.retryTimer).not.toBeNull()
    // 真实 close 事件晚到/重复触发：幂等忽略，不清空/不重建重连定时器
    const scheduled = h.controller.ctrl.retryTimer
    ws.readyState = FakeWebSocket.CLOSED
    ws.onclose()
    ws.onclose()
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors()).toHaveLength(1)
    expect(h.controller.ctrl.retryTimer).toBe(scheduled)
    vi.advanceTimersByTime(2999)
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('close() 抛错时 watchdog 兜底仍能收尾进入重连', () => {
    vi.useFakeTimers()
    class ThrowCloseWebSocket extends FakeWebSocket {
      close() {
        this.closeCalls++
        this.readyState = FakeWebSocket.CLOSED
        throw new Error('close failed')
      }
    }
    const h = makeHarness(ThrowCloseWebSocket)
    h.controller.start()
    const ws = FakeWebSocket.instances.at(-1)
    ws.readyState = FakeWebSocket.OPEN
    ws.onopen()
    expect(() => vi.advanceTimersByTime(30000)).not.toThrow()
    expect(ws.closeCalls).toBe(1)
    expect(h.controller.retryRef.current).toBe(1)
    expect(h.errors().at(-1)).toContain('30 秒内未收到数据')
    expect(h.controller.ctrl.retryTimer).not.toBeNull()
  })

  it('连续失败超过 SHIP_RETRY_LIMIT 仍切演示数据，退避序列未被握手超时破坏', () => {
    vi.useFakeTimers()
    const h = makeHarness(FakeWebSocket)
    h.controller.start()
    const delays = []
    for (let attempt = 1; attempt <= 7; attempt++) {
      const ws = FakeWebSocket.instances.at(-1)
      ws.readyState = FakeWebSocket.OPEN
      ws.onopen()
      ws.readyState = FakeWebSocket.CLOSED
      ws.onclose()
      if (attempt <= 6) {
        expect(h.controller.retryRef.current).toBe(attempt)
        const err = h.errors().at(-1)
        expect(err).toContain(`第 ${attempt} 次`)
        const m = err.match(/将在 (\d+) 秒后重连/)
        expect(m).toBeTruthy()
        delays.push(Number(m[1]))
        vi.advanceTimersByTime(shipRetryDelayMs(attempt))
        expect(FakeWebSocket.instances).toHaveLength(attempt + 1)
      } else {
        expect(h.controller.retryRef.current).toBe(7)
        expect(h.state.demos).toBe(1)
        expect(h.errors().at(-1)).toContain('连续多次重连失败')
        expect(h.controller.ctrl.retryTimer).toBeNull()
      }
    }
    expect(delays).toEqual([3, 5, 7, 10, 15, 23])
  })
})

// ── A-11 前端 / Worker 超时预算契约 ────────────────────────────────────
describe('A-11 前端超时预算覆盖 Worker 最坏合法时延', () => {
  it('flights / typhoon list / typhoon detail 的前端超时 ≥ Worker 最坏回退预算', () => {
    expect(flightsWorstCaseMs()).toBe(18000)
    expect(typhoonListWorstCaseMs()).toBe(18000)
    expect(typhoonDetailWorstCaseMs()).toBe(9000)
    expect(FRONTEND_TIMEOUTS.flights).toBeGreaterThanOrEqual(flightsWorstCaseMs())
    expect(FRONTEND_TIMEOUTS.typhoonList).toBeGreaterThanOrEqual(typhoonListWorstCaseMs())
    expect(FRONTEND_TIMEOUTS.typhoonDetail).toBeGreaterThanOrEqual(typhoonDetailWorstCaseMs())
    // 有余量但有界
    expect(FRONTEND_TIMEOUTS.flights).toBeLessThanOrEqual(flightsWorstCaseMs() + 10000)
    expect(FRONTEND_TIMEOUTS.typhoonList).toBeLessThanOrEqual(typhoonListWorstCaseMs() + 10000)
    expect(FRONTEND_TIMEOUTS.typhoonDetail).toBeLessThanOrEqual(typhoonDetailWorstCaseMs() + 10000)
  })

  it('tle / satcat 镜像 TLE_POLICY 且覆盖各自 Worker 最坏预算', () => {
    expect(FRONTEND_TIMEOUTS.tle).toBe(TLE_POLICY.WORKER_TIMEOUT_MS)
    expect(FRONTEND_TIMEOUTS.satcat).toBe(TLE_POLICY.SATCAT_TIMEOUT_MS)
    expect(FRONTEND_TIMEOUTS.tle).toBeGreaterThan(tleWorstCaseMs())
    expect(FRONTEND_TIMEOUTS.satcat).toBeGreaterThan(satcatWorstCaseMs())
    expect(tleWorstCaseMs()).toBe(75500)
    expect(satcatWorstCaseMs()).toBe(72500)
  })

  it('预算对象冻结，防止运行时被改写', () => {
    expect(Object.isFrozen(FRONTEND_TIMEOUTS)).toBe(true)
  })

  it('三个 hook 实际使用统一常量而不是各自写死数字', () => {
    const flights = read('src/hooks/useFlights.js')
    const typhoons = read('src/hooks/useTyphoons.js')
    const sats = read('src/hooks/useSatellites.js')
    expect(flights).toMatch(/signalWithTimeout\(ctrl, FRONTEND_TIMEOUTS\.flights\)/)
    expect(typhoons).toMatch(/FRONTEND_TIMEOUTS\.typhoonList/)
    expect(typhoons).toMatch(/FRONTEND_TIMEOUTS\.typhoonDetail/)
    expect(sats).toMatch(/createTleLoader\([\s\S]*?policy: TLE_POLICY/)
    expect(sats).toMatch(/timeoutMs = TLE_POLICY\.SATCAT_TIMEOUT_MS/)
    // 不再残留旧的前端超时字面量
    expect(flights).not.toMatch(/signalWithTimeout\(ctrl, 15000\)/)
    expect(typhoons).not.toMatch(/,\s*10000\)/)
  })

  it('Worker 计划本身：航班与台风列表各两段、详情一段', () => {
    expect(UPSTREAM['/flights'].timeoutMs * UPSTREAM['/flights'].attempts).toBeGreaterThan(0)
    expect(flightsWorstCaseMs()).toBe(2 * (UPSTREAM['/flights'].timeoutMs * UPSTREAM['/flights'].attempts + UPSTREAM['/flights'].retryDelayMs * (UPSTREAM['/flights'].attempts - 1)))
    expect(typhoonListWorstCaseMs()).toBe(2 * UPSTREAM['/typhoon/list'].timeoutMs)
    expect(typhoonDetailWorstCaseMs()).toBe(UPSTREAM['/typhoon/detail'].timeoutMs)
  })
})

// ── A-16 选中项对账纯函数与接线 ───────────────────────────────────────
describe('A-16 选中项对账', () => {
  it('目标仍在列表 → 指向最新对象且不触发播报；消失 → 清空并标记 cleared', () => {
    const old = { id: 'q1', mag: 5.0 }
    const fresh = { id: 'q1', mag: 5.1 }
    const same = reconcileSelection(old, [fresh], { exists: false, idOf: (q) => q?.id })
    expect(same).toEqual({ next: fresh, changed: true, cleared: false })
    const gone = reconcileSelection(old, [{ id: 'q2' }], { exists: false, idOf: (q) => q?.id })
    expect(gone).toEqual({ next: null, changed: true, cleared: true })
    const unchanged = reconcileSelection(fresh, [fresh], { exists: false, idOf: (q) => q?.id })
    expect(unchanged).toEqual({ next: fresh, changed: false, cleared: false })
  })

  it('默认卫星口径（exists 默认 true）：不在列表但星历探针存在时保留引用；明确 exists:false 才清除', () => {
    const sat = { norad: '25544', name: 'ISS' }
    expect(reconcileSelection(sat, [], { exists: true })).toEqual({ next: sat, changed: false, cleared: false })
    expect(reconcileSelection(sat, [], { exists: false })).toEqual({ next: null, changed: true, cleared: true })
  })

  it('null / 非数组 / 无匹配 id 不崩溃', () => {
    expect(reconcileSelection(null, [], { exists: false })).toEqual({ next: null, changed: false, cleared: false })
    const cur = { mmsi: 1 }
    expect(reconcileSelection(cur, null, { exists: false, idOf: (s) => String(s?.mmsi) }))
      .toEqual({ next: null, changed: true, cleared: true })
  })

  it.each([
    ['quake', "idOf: (q) => q?.id", '已取消选中地震'],
    ['ship', "idOf: (s) => String(s?.mmsi ?? s?.id)", '已取消选中船舶'],
  ])('App 对 %s 使用统一对账并播报', (_mode, opts, msg) => {
    expect(appSrc).toContain(opts)
    expect(appSrc).toContain('exists: false')
    expect(appSrc).toContain(msg)
  })

  it('flight 目标消失时清空选中、取消详情请求并播报；typhoon 明确清空 activeId 并播报', () => {
    const flightStart = appSrc.indexOf('A-16 统一对账')
    expect(flightStart).toBeGreaterThan(-1)
    const block = appSrc.slice(flightStart)
    expect(block).toMatch(/fl\.flights\.some\(\(f\) => f\.hex === selectedFlight\)/)
    expect(block).toMatch(/flightInfoSeqRef\.current\+\+/)
    expect(block).toMatch(/setFlightInfo\(null\)/)
    expect(block).toContain('已取消选中航班')
    expect(block).toMatch(/ty\.typhoons\.some\(\(t\) => t\.id === activeId\)/)
    expect(block).toMatch(/setActiveId\(null\)/)
    expect(block).toContain('已取消选中台风')
    // 对账 effect 只改状态与播报，不带镜头动画
    expect(block).not.toMatch(/flyToMode|fitBounds|scrollIntoView/)
  })

  it('卫星对账仍以完整星历探针判断是否真正消失', () => {
    expect(appSrc).toMatch(/sat\.getOrbitPath\(selectedSat, 24\)\.length > 0/)
    expect(appSrc).toMatch(/reconcileSelection\(selectedSat, sat\.satellites, \{ exists \}\)/)
  })
})

// ── A-14 / A-15 hash 路由与 skip link ─────────────────────────────────
describe('A-14 / A-15 内容路由与 skip link', () => {
  it('初始 mode 直接走 parseHash（支持 #/module/<id>）并保留 legacy 片段', () => {
    expect(appSrc).toContain("useState(() => modeFromHash() || 'typhoon')")
    const start = appSrc.indexOf('function modeFromHash')
    expect(start).toBeGreaterThan(-1)
    const block = appSrc.slice(start, start + 420)
    expect(block).toMatch(/parseHash\(window\.location\.hash\)/)
    expect(block).toMatch(/if \(route\?\.kind === 'module'\) return route\.to/)
    expect(block).toMatch(/return legacyModeFromHash\(\)/)
  })

  it('hashchange 监听统一处理 module / guide / legacy，并在卸载时移除', () => {
    const start = appSrc.indexOf('const applyHash = () =>')
    expect(start).toBeGreaterThan(-1)
    const block = appSrc.slice(start, start + 900)
    expect(block).toMatch(/parseHash\(window\.location\.hash\)/)
    expect(block).toMatch(/route\?\.kind === 'module'[\s\S]*setMode\(route\.to\)/)
    expect(block).toMatch(/route\?\.kind === 'guide'[\s\S]*setHelpGuide\(route\.to\)/)
    expect(block).toMatch(/legacyModeFromHash\(\)/)
    expect(block).toMatch(/window\.addEventListener\('hashchange', applyHash\)/)
    expect(block).toMatch(/window\.removeEventListener\('hashchange', applyHash\)/)
  })

  it('closeGuide 恢复当前模块的 moduleHref，而不是清空 hash', () => {
    const start = appSrc.indexOf('const closeGuide = () =>')
    expect(start).toBeGreaterThan(-1)
    const block = appSrc.slice(start, start + 450)
    expect(block).toContain('moduleHref(mode)')
    expect(block).toMatch(/window\.history\.replaceState\(null, '', `\$\{window\.location\.pathname\}\$\{window\.location\.search\}\$\{href\}`\)/)
    expect(block).not.toMatch(/replaceState\(null, '', window\.location\.pathname \+ window\.location\.search\)/)
    expect(block).not.toContain('#')
  })

  it('skip link 阻止默认跳转并聚焦 #gp-main，不改写 location.hash', () => {
    const start = appSrc.indexOf('const onSkipToMain = useCallback')
    expect(start).toBeGreaterThan(-1)
    const block = appSrc.slice(start, start + 260)
    expect(block).toMatch(/e\.preventDefault\?\.\(\)/)
    expect(block).toMatch(/document\.getElementById\('gp-main'\)\?\.focus\?\.\(\)/)
    expect(block).not.toMatch(/location\.hash|setMode|history\./)
    expect(appSrc).toMatch(/<a className="gp-skip-link" href="#gp-main" onClick=\{onSkipToMain\}>/)
  })
})

// ── A-24 港口标签：视口裁剪 / 短名 / 碰撞 / 主要优先 ───────────────────
describe('A-24 港口标签', () => {
  it('inLabelViewport：无 bounds / 非有限 zoom 保留；屏幕外与贴边裁剪', () => {
    expect(inLabelViewport([103.8, 1.26], 10, null)).toBe(true)
    expect(inLabelViewport([103.8, 1.26], NaN, [100, 0, 110, 20])).toBe(true)
    expect(inLabelViewport([103.8, 1.26], 10, [100, 0, 110, 20])).toBe(true)
    expect(inLabelViewport([109.99, 10], 10, [100, 0, 110, 20])).toBe(false)
    expect(inLabelViewport([100.01, 10], 10, [100, 0, 110, 20])).toBe(false)
    // 跨 ±180° 的 bounds 也要正确判断
    expect(inLabelViewport([179, 0], 5, [170, -10, -170, 10])).toBe(true)
    expect(inLabelViewport([171, 0], 5, [170, -10, -170, 10])).toBe(false)
  })

  it('portLabelData：zoom<5 只留主要港口；>=5 全部；compact 用短名并保留完整 fullName', () => {
    const low = portLabelData(4, null, false)
    expect(low.length).toBe(PORTS.filter((p) => p.major).length)
    expect(low.length).toBe(4)
    expect(low.every((p) => p.major)).toBe(true)

    const all = portLabelData(6, null, true)
    expect(all).toHaveLength(PORTS.length)
    for (const p of all) {
      expect(p.kind).toBe('port')
      expect(p.fullName).toBe(p.name)
      expect(p.label).toBe(p.short)
    }
    const wide = portLabelData(10, null, false)
    expect(wide[0].label).toBe(wide[0].fullName)
  })

  it('portLabelData 按视口裁剪：只输出视野内港口', () => {
    const inView = portLabelData(10, [100, 0, 110, 20], false)
    const names = inView.map((p) => p.name)
    expect(names.some((n) => n.includes('新加坡'))).toBe(true)
    expect(names.some((n) => n.includes('巴生港'))).toBe(true)
    expect(names.some((n) => n.includes('丹戎帕拉帕斯'))).toBe(true)
    expect(names.some((n) => n.includes('曼谷'))).toBe(true)
    expect(names.some((n) => n.includes('胡志明'))).toBe(true)
    expect(names.some((n) => n.includes('雅加达'))).toBe(false)
    expect(names.some((n) => n.includes('仰光'))).toBe(false)
    for (const p of inView) {
      expect(p.coord[0]).toBeGreaterThan(100)
      expect(p.coord[0]).toBeLessThan(110)
      expect(p.coord[1]).toBeGreaterThan(0)
      expect(p.coord[1]).toBeLessThan(20)
    }
  })

  it('portLabelData 视口内碰撞避让：主要港口优先，窄屏短名更晚碰撞，标记不随标签隐藏', () => {
    const tight = [95, -10, 115, 25]
    // zoom 7：新加坡（major）与丹戎帕拉帕斯（非 major）标签矩形重叠，只保留新加坡
    const labels7 = portLabelData(7, tight, false)
    const names7 = labels7.map((p) => p.name)
    expect(names7.some((n) => n.includes('新加坡'))).toBe(true)
    expect(names7.some((n) => n.includes('丹戎帕拉帕斯'))).toBe(false)
    expect(names7.some((n) => n.includes('巴生港'))).toBe(true)
    // 标记数据独立，不因标签被碰撞剔除而消失
    const markers7 = portMarkerData(7, tight)
    expect(markers7).toHaveLength(PORTS.length)
    expect(markers7.some((p) => p.name.includes('丹戎帕拉帕斯'))).toBe(true)
    // 放大后像素间距足够，两个港口标签都能显示
    const labels10 = portLabelData(10, tight, false)
    const names10 = labels10.map((p) => p.name)
    expect(names10.some((n) => n.includes('新加坡'))).toBe(true)
    expect(names10.some((n) => n.includes('丹戎帕拉帕斯'))).toBe(true)
    // 无 bounds 时无法做像素碰撞，保留全部候选
    expect(portLabelData(6, null, false)).toHaveLength(PORTS.length)
  })

  it('buildShipLayers 端口标记包含视口内全部港口，标签使用自实现碰撞避让数据', () => {
    const bounds = [95, -10, 115, 25]
    const layers = buildShipLayers({ ships: [], selected: null, colorBy: 'type', visibleTypes: {}, visibleCountries: new Set(), onClick: () => {}, zoom: 7, bounds, compact: false })
    const ports = layers.find((l) => l.id === 'ports')
    const labels = layers.find((l) => l.id === 'port-labels')
    expect(ports).toBeTruthy()
    expect(labels).toBeTruthy()
    expect(ports.props.data).toHaveLength(PORTS.length)
    expect(labels.props.data.length).toBeLessThan(ports.props.data.length)
    expect(labels.props.data.some((d) => d.name.includes('新加坡'))).toBe(true)
    expect(labels.props.data.some((d) => d.name.includes('丹戎帕拉帕斯'))).toBe(false)
    // 不再依赖 deck.gl CollisionFilterExtension（实测会隐藏 TextLayer 全部标签）
    expect(labels.props.collisionEnabled).toBeUndefined()
    expect(labels.props.extensions).toHaveLength(0)
  })
})

// ── A-25 卫星地球键盘控制与可访问名称（源码契约；SSR 断言在 DOM 测试）───
describe('A-25 卫星地球键盘控制', () => {
  const globe = read('src/components/SatelliteGlobe.jsx')

  it('canvas 可聚焦、有说明性 aria-label 与键盘帮助，并关闭内置 controller 键盘以免双重响应', () => {
    expect(globe).toMatch(/<canvas[\s\S]*role="img"[\s\S]*tabIndex=\{0\}/)
    expect(globe).toMatch(/aria-label="[^"]*方向键[^"]*"/)
    expect(globe).toContain('aria-describedby="gp-globe-kbd-help"')
    expect(globe).toContain('id="gp-globe-kbd-help"')
    expect(globe).toContain('onKeyDown={onCanvasKeyDown}')
    expect(globe).toMatch(/controller:\s*\{\s*keyboard:\s*false\s*\}/)
  })

  it('方向键平移、+/-/PageUp/PageDown 缩放、Home/0 重置；镜头被钳制并规范化经度', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', "'+'", "'='", "'-'", "'_'", 'PageUp', 'PageDown', 'Home', "'0'"]) {
      expect(globe, key).toContain(key)
    }
    expect(globe).toMatch(/e\.shiftKey \? 12 : 4/)
    expect(globe).toMatch(/e\.preventDefault\(\)/)
    expect(globe).toMatch(/clamp\(vs\.latitude \+ dLat, -85, 85\)/)
    expect(globe).toMatch(/clamp\(vs\.zoom \+ dZoom, minZoom, maxZoom\)/)
    expect(globe).toMatch(/normalizeLongitude\(vs\.longitude \+ dLon\)/)
  })

  it('提供等价的可点击放大/缩小/重置按钮（隐藏 MapControls 时仍可操作）', () => {
    expect(globe).toContain('aria-label="放大 3D 地球"')
    expect(globe).toContain('aria-label="缩小 3D 地球"')
    expect(globe).toContain('aria-label="重置 3D 地球视角"')
    expect(globe).toMatch(/moveCamera\(\{ dZoom: 0\.5 \}\)/)
    expect(globe).toMatch(/moveCamera\(\{ dZoom: -0\.5 \}\)/)
    expect(globe).toMatch(/moveCamera\(\{ reset: true \}\)/)
  })
})

// ── A-26 署名条完整显示与避让 ─────────────────────────────────────────
describe('A-26 地图署名条', () => {
  it('署名条允许换行且以实测高度驱动图例避让', () => {
    const attribBlock = stylesSrc.slice(stylesSrc.indexOf('.map .maplibregl-ctrl-attrib'), stylesSrc.indexOf('.map .maplibregl-ctrl-attrib') + 600)
    expect(attribBlock).toMatch(/max-width:\s*calc\(100vw - var\(--s-4\)\)/)
    expect(attribBlock).toMatch(/white-space:\s*normal/)
    expect(attribBlock).toMatch(/overflow-wrap:\s*anywhere/)
    expect(attribBlock).toMatch(/font-size:\s*var\(--gp-fs-label\)/)
    expect(stylesSrc).toMatch(/\.app\s*\{\s*--attrib-band:\s*calc\(max\(48px, var\(--gp-attrib-h, 0px\)\) \+ var\(--s-2\)\);/)
    expect(appSrc).toContain("root.style.setProperty('--gp-attrib-h'")
    expect(appSrc).toMatch(/querySelector\?\.\('\.maplibregl-ctrl-attrib'\)/)
    expect(appSrc).toMatch(/observeEl\(root\.querySelector\('\.maplibregl-ctrl-bottom-right'\)\)/)
  })
})

// ── A-27 抽屉把手可拖拽且具 44px 触控目标 ──────────────────────────────
describe('A-27 抽屉把手', () => {
  const panelFrame = read('src/components/ui/PanelFrame.jsx')
  const panelsCss = read('src/components/panels.css')

  it('把手是真实按钮：带指针事件、阈值切换与点击抑制', () => {
    expect(panelFrame).toMatch(/<button[\s\S]{0,260}className="gp-sheet-handle gp-btn-reset"/)
    expect(panelFrame).toMatch(/onPointerDown=\{onHandlePointerDown\}/)
    expect(panelFrame).toMatch(/onPointerMove=\{onHandlePointerMove\}/)
    expect(panelFrame).toMatch(/onPointerUp=\{onHandlePointerEnd\}/)
    expect(panelFrame).toMatch(/onPointerCancel=/)
    expect(panelFrame).toMatch(/onClick=\{onHandleClick\}/)
    expect(panelFrame).toMatch(/const SHEET_DRAG_THRESHOLD = 28/)
    expect(panelFrame).toMatch(/Math\.abs\(dy\) >= SHEET_DRAG_THRESHOLD/)
    expect(panelFrame).toMatch(/d\.suppressClick = true/)
    expect(panelFrame).toMatch(/if \(dragRef\.current\.suppressClick\)/)
    expect(panelFrame).toMatch(/aria-label=\{open \? .*向下拖动收起.* : .*向上拖动展开.*\}/)
  })

  it('移动端把手为 44px 触控目标、禁触控滚动并保留 focus-visible', () => {
    expect(panelsCss).toMatch(/\.gp-sheet-handle\s*\{[\s\S]*?height:\s*44px;/)
    expect(panelsCss).toMatch(/\.gp-sheet-handle\s*\{[\s\S]*?touch-action:\s*none;/)
    expect(panelsCss).toMatch(/\.gp-sheet-handle:focus-visible\s*\{/)
  })
})

// ── A-28 键盘选中后焦点迁到详情，且不影响地图点选 ─────────────────────
describe('A-28 详情焦点管理', () => {
  const panelFrame = read('src/components/ui/PanelFrame.jsx')

  it('PanelFrame 仅在焦点位于面板内时把焦点移到详情（preventScroll）', () => {
    const start = panelFrame.indexOf('const focusDetail = () =>')
    expect(start).toBeGreaterThan(-1)
    const block = panelFrame.slice(start, start + 520)
    expect(block).toMatch(/body\.querySelector\?\.\('\[data-gp-detail\]'\)/)
    expect(block).toMatch(/section\.contains\(active\)/)
    expect(block).toMatch(/active === section/)
    expect(block).toMatch(/detail\.setAttribute\('tabindex', '-1'\)/)
    expect(block).toMatch(/detail\.focus\?\.\(\{ preventScroll: true \}\)/)
    expect(block).not.toMatch(/map\.|canvas/)
    // reveal 先于 focusDetail；原有 reveal 只按 revealKey 变化触发
    expect(panelFrame).toMatch(/reveal\(\)\s*\n\s*focusDetail\(\)/)
    expect(panelFrame).toMatch(/if \(revealKey === mountRevealRef\.current && !hasRevealedRef\.current\) return/)
  })
})

// ── A-29 反经线（±180°）──
describe('A-29 反经线经度处理', () => {
  it('normalizeLongitude / shortestLonDelta / unwrapLongitude 基本性质', () => {
    expect(normalizeLongitude(181)).toBe(-179)
    expect(normalizeLongitude(-181)).toBe(179)
    expect(normalizeLongitude(360)).toBe(0)
    expect(normalizeLongitude(0)).toBe(0)
    expect(Number.isNaN(normalizeLongitude(NaN))).toBe(true)
    expect(shortestLonDelta(179, -179)).toBe(2)
    expect(shortestLonDelta(-179, 179)).toBe(-2)
    expect(shortestLonDelta(10, 350)).toBe(-20)
    expect(unwrapLongitude(null, 179)).toBe(179)
    expect(unwrapLongitude(179, -179)).toBe(181)
    expect(unwrapLongitude(181, -178)).toBe(182)
    expect(unwrapLongitude(-179, 179)).toBe(-181)
  })

  it('continuousLonRange 跨 179 → -179 得到连续范围（宽 2°，不是 358°）', () => {
    const r = continuousLonRange([[179, 10], [-179, 12]])
    expect(r.max - r.min).toBeCloseTo(2, 6)
    expect(r.min).toBeCloseTo(179, 6)
    expect(r.max).toBeCloseTo(181, 6)
    const straight = continuousLonRange([[120, 20], [125, 21]])
    expect(straight.min).toBe(120)
    expect(straight.max).toBe(125)
    expect(straight.lons).toEqual([120, 125])
    const invalid = continuousLonRange([[NaN, 1], [120, 20]])
    expect(invalid.min).toBe(120)
    expect(invalid.max).toBe(120)
    const empty = continuousLonRange([])
    expect(Number.isNaN(empty.min)).toBe(true)
    expect(Number.isNaN(empty.max)).toBe(true)
  })

  it('cityImpact 沿最短经度路径插值，跨日界线不误判为绕地球一周', () => {
    const track = [
      { coord: [179, 10], time: 1000 },
      { coord: [-179, 10], time: 2000 },
    ]
    const nearDateline = cityImpact(track, { coord: [179.5, 10] }, 300)
    expect(nearDateline).toBeTruthy()
    expect(nearDateline.dist).toBeLessThan(100)
    expect(nearDateline.time).toBeGreaterThanOrEqual(1000)
    expect(nearDateline.time).toBeLessThanOrEqual(2000)
    const otherSide = cityImpact(track, { coord: [-179.5, 10] }, 300)
    expect(otherSide).toBeTruthy()
    expect(otherSide.dist).toBeLessThan(100)
    expect(cityImpact(track, { coord: [0, 10] }, 300)).toBeNull()
  })

  it('台风图层对已观测路径与预报路径开启 wrapLongitude；App fitBounds 用 continuousLonRange', () => {
    expect(read('src/layers/typhoonLayers.js').match(/wrapLongitude:\s*true/g)?.length || 0).toBeGreaterThanOrEqual(2)
    expect(appSrc).toMatch(/continuousLonRange\(pts\)/)
    expect(appSrc).toMatch(/fitBounds\(\s*\[\[minLon/)
    const layers = buildTyphoonLayers({
      typhoon: {
        id: 'x', track: [{ time: 1, coord: [179, 10], cat: 'TS' }, { time: 2, coord: [-179, 11], cat: 'TY' }],
        forecasts: { CMA: [{ time: 3, coord: [-178, 12], cat: 'STY' }] },
      },
      timeIdx: 1, agencies: { CMA: true }, onClickPoint: () => {},
    })
    expect(layers.find((l) => l.id === 'track-line').props.wrapLongitude).toBe(true)
    expect(layers.find((l) => l.id === 'fc-line-CMA').props.wrapLongitude).toBe(true)
  })
})

// ── A-30 卫星半径上下限必须是 number ──────────────────────────────────
describe('A-30 卫星像素半径上下限', () => {
  const makeSats = () => [
    { id: '1', norad: '1', name: 'ISS', group: 'stations', lon: 10, lat: 10, alt: 420000 },
    { id: '2', norad: '2', name: 'STAR', group: 'starlink', lon: 11, lat: 10, alt: 550000 },
    { id: '3', norad: '3', name: 'UNK', group: 'unknown-group', lon: 12, lat: 10, alt: 500000 },
  ]

  it('SAT_RADIUS_MIN/MAX_PIXELS 是有限 number', () => {
    expect(typeof SAT_RADIUS_MIN_PIXELS).toBe('number')
    expect(typeof SAT_RADIUS_MAX_PIXELS).toBe('number')
    expect(Number.isFinite(SAT_RADIUS_MIN_PIXELS)).toBe(true)
    expect(Number.isFinite(SAT_RADIUS_MAX_PIXELS)).toBe(true)
    expect(SAT_RADIUS_MIN_PIXELS).toBeLessThan(SAT_RADIUS_MAX_PIXELS)
  })

  it('satellites 图层 radiusUnits=pixels、上下限为 number，分组半径由 getRadius 表达且可见差异', () => {
    resetSatelliteLayerCache()
    const layers = buildSatelliteLayers({
      satellites: makeSats(), selected: null, orbitPath: [],
      visibleGroups: { stations: true, starlink: true, others: true },
      showFootprint: false, frame: 1, camera: { lon: 0, lat: 0 },
    })
    const layer = layers.find((l) => l.id === 'satellites')
    expect(layer).toBeTruthy()
    expect(layer.props.radiusUnits).toBe('pixels')
    expect(typeof layer.props.radiusMinPixels).toBe('number')
    expect(typeof layer.props.radiusMaxPixels).toBe('number')
    expect(layer.props.radiusMinPixels).toBe(SAT_RADIUS_MIN_PIXELS)
    expect(layer.props.radiusMaxPixels).toBe(SAT_RADIUS_MAX_PIXELS)
    expect(typeof layer.props.getRadius).toBe('function')
    const byGroup = (group) => layer.props.getRadius({ id: 'x', group })
    expect(byGroup('stations')).toBe(GROUP_RADIUS_PX.stations)
    expect(byGroup('starlink')).toBe(GROUP_RADIUS_PX.starlink)
    expect(byGroup('stations')).toBeGreaterThan(byGroup('starlink'))
    expect(byGroup('nope')).toBe(GROUP_RADIUS_PX.others)
    expect(layer.props.stroked).toBe(true)
    resetSatelliteLayerCache()
  })
})

// ── A-32 非有限时间戳 ─────────────────────────────────────────────────
describe('A-32 非有限时间戳', () => {
  const feature = (id, time, extra = {}) => ({
    id,
    properties: { mag: 4.5, place: 'x', time, url: 'https://example.com', tsunami: 0, ...extra },
    geometry: { coordinates: [120, 20, 10] },
  })

  it('normalizeQuakes 丢弃 NaN / Infinity / 缺失 / 非数字时间，保留有限并按时间倒序', () => {
    const gj = {
      features: [
        feature('a', NOW - 1000),
        feature('nan', NaN),
        feature('inf', Infinity),
        feature('ninf', -Infinity),
        feature('missing', undefined),
        feature('str', 'not-a-time'),
        feature('b', NOW),
        feature('c', NOW - 5000),
      ],
    }
    const out = normalizeQuakes(gj)
    expect(out.map((q) => q.id)).toEqual(['b', 'a', 'c'])
    for (const q of out) expect(Number.isFinite(q.time)).toBe(true)
  })

  it('非有限坐标 / 缺少几何的要素被丢弃', () => {
    const bad = { id: 'bad', properties: { mag: 4 }, geometry: { coordinates: [Infinity, 20] } }
    const noGeom = { id: 'noGeom', properties: { mag: 4, time: NOW } }
    const out = normalizeQuakes({ features: [bad, noGeom, feature('ok', NOW)] })
    expect(out.map((q) => q.id)).toEqual(['ok'])
  })

  it('timeAgo 对非有限时间/时钟返回 —，永不输出 NaN', () => {
    for (const t of [NaN, Infinity, -Infinity, undefined, null, '2026-01-01']) {
      const out = timeAgo(t, NOW)
      expect(out, String(t)).toBe('—')
      expect(out).not.toContain('NaN')
    }
    expect(timeAgo(NOW - 10_000, NOW)).toBe('10 秒前')
    expect(timeAgo(NOW - 3600e3, NOW)).toBe('1 小时前')
    expect(timeAgo(NOW, NaN)).toBe('—')
  })
})

// ── A-33 重连退避常量与文案单一事实源 ────────────────────────────────
describe('A-33 船舶重连退避文案与常量', () => {
  it('退避序列：3s 起、每次 ×1.5、上限约 22.8s，非法 attempt 按第 1 次', () => {
    expect(SHIP_RETRY_INITIAL_MS).toBe(3000)
    expect(SHIP_RETRY_FACTOR).toBe(1.5)
    expect(SHIP_RETRY_LIMIT).toBe(6)
    expect(SHIP_RETRY_MAX_MS).toBe(22800)
    expect(shipRetryDelayMs(1)).toBe(3000)
    expect(shipRetryDelayMs(2)).toBe(4500)
    expect(shipRetryDelayMs(3)).toBe(6750)
    expect(shipRetryDelayMs(4)).toBe(10125)
    expect(shipRetryDelayMs(6)).toBeCloseTo(22781.25, 2)
    expect(shipRetryDelayMs(6)).toBeLessThanOrEqual(SHIP_RETRY_MAX_MS)
    expect(shipRetryDelayMs(7)).toBe(22800)
    expect(shipRetryDelayMs(0)).toBe(3000)
    expect(shipRetryDelayMs(-3)).toBe(3000)
    expect(shipRetryDelayMs(NaN)).toBe(3000)
    expect(shipRetryDelayMs(Infinity)).toBe(3000)
  })

  it('sources 与 useShips 使用同一常量口径，不残留 2 秒 / 30 秒上限的旧文案', () => {
    const sources = read('src/content/sources.js')
    expect(sources).toContain('退避约 3 秒起、每次 ×1.5、最长约 22.8 秒')
    expect(sources).toContain('连续失败超过 6 次切演示数据')
    expect(sources).not.toMatch(/2 秒起/)
    expect(sources).not.toMatch(/上限\s*30\s*秒|30\s*秒上限/)
    const ships = read('src/hooks/useShips.js')
    expect(ships).toMatch(/import \{ shipRetryDelayMs, SHIP_RETRY_LIMIT \} from '\.\/shipBackoff\.js'/)
    expect(ships).toMatch(/const delay = shipRetryDelayMs\(retryRef\.current\)/)
    expect(ships).toMatch(/if \(retryRef\.current > SHIP_RETRY_LIMIT\)/)
    expect(ships).not.toContain('Math.min(30000')
    expect(ships).not.toMatch(/2000 \* Math\.pow/)
  })
})

// ── A-38 Worker 响应头契约消费 ────────────────────────────────────────
describe('A-38 响应头解析与文案消费', () => {
  it('parseRetryAfter：秒数、HTTP 日期、非法值', () => {
    expect(parseRetryAfter('1800', NOW)).toBe(1800)
    expect(parseRetryAfter(' 90.2 ', NOW)).toBe(91)
    expect(parseRetryAfter('0', NOW)).toBe(0)
    expect(parseRetryAfter(new Date(NOW + 120_000).toUTCString(), NOW)).toBe(120)
    expect(parseRetryAfter(new Date(NOW - 5000).toUTCString(), NOW)).toBe(0)
    expect(parseRetryAfter('', NOW)).toBeNull()
    expect(parseRetryAfter(null, NOW)).toBeNull()
    expect(parseRetryAfter('soon', NOW)).toBeNull()
  })

  it('readWorkerHeaders：大小写不敏感、缺失不伪造 0、stale 可由 X-Cache 推断', () => {
    const h = readWorkerHeaders({
      'x-cache': 'stale',
      'x-cache-age': '12',
      'x-stale': '1',
      'x-source': 'primary',
      'x-upstream-name': 'Celestrak',
      'x-upstream-error': 'UPSTREAM_TIMEOUT',
      'retry-after': '1800',
    }, { now: NOW })
    expect(h).toEqual({
      cache: 'STALE', stale: true, staleAgeMs: null, cacheAgeMs: 12000, source: 'primary',
      upstreamName: 'celestrak', upstreamError: 'UPSTREAM_TIMEOUT', retryAfterS: 1800,
    })
    const hit = readWorkerHeaders({ get: (k) => (k.toLowerCase() === 'x-cache' ? 'HIT' : k.toLowerCase() === 'x-stale-age' ? '45' : null) }, { now: NOW })
    expect(hit.cache).toBe('HIT')
    expect(hit.stale).toBe(false)
    expect(hit.staleAgeMs).toBe(45000)
    expect(hit.cacheAgeMs).toBeNull()
    expect(hit.retryAfterS).toBeNull()
    // X-Cache-Age：'0' 是合法 0；缺失/空/非法/负数必须是 null（不伪造 0）
    expect(readWorkerHeaders({ 'X-Cache-Age': '0' }).cacheAgeMs).toBe(0)
    for (const bad of ['', 'oops', '-3', null, undefined]) {
      expect(readWorkerHeaders({ 'X-Cache-Age': bad }).cacheAgeMs, String(bad)).toBeNull()
    }
    const empty = readWorkerHeaders(null, { now: NOW })
    expect(empty).toEqual({
      cache: null, stale: false, staleAgeMs: null, cacheAgeMs: null, source: null,
      upstreamName: null, upstreamError: null, retryAfterS: null,
    })
  })

  it('flightSourceText / typhoonOriginText / retryAfterText 输出中文可读说明', () => {
    expect(flightSourceText('adsb.lol', { cache: 'HIT' })).toBe('adsb.lol · 边缘缓存')
    expect(flightSourceText('adsb.lol', { stale: true, staleAgeMs: 120_000 })).toBe('adsb.lol · 陈旧副本（2 分钟前）')
    expect(flightSourceText(null, {})).toContain('ADS-B')
    expect(typhoonOriginText({ via: 'direct' })).toContain('直连主源')
    expect(typhoonOriginText({ source: 'primary', cache: 'HIT' })).toContain('主源')
    expect(typhoonOriginText({ source: 'primary', cache: 'HIT' })).toContain('边缘缓存')
    expect(typhoonOriginText({ source: 'fallback' })).toContain('回退上一年度')
    const staleOrigin = typhoonOriginText({ source: 'primary', stale: true, staleAgeMs: 180_000 })
    expect(staleOrigin).toContain('陈旧副本')
    expect(staleOrigin).toContain('3 分钟前')
    expect(retryAfterText(45)).toBe('45 秒')
    expect(retryAfterText(1800)).toBe('30 分钟')
    expect(retryAfterText(7200)).toBe('2.0 小时')
    expect(retryAfterText(0)).toBeNull()
    expect(retryAfterText('x')).toBeNull()
  })

  it('describeTleReasons 渲染 stale 副本年龄与 Retry-After 建议等待，不暴露英文头名', () => {
    const stale = describeTleReasons({ notes: ['worker-stale-copy'], workerStaleAgeMs: 123_000 })
    const staleItem = stale.items.find((i) => i.code === 'worker-stale-copy')
    expect(staleItem.text).toContain('该边缘副本已存放')
    expect(staleItem.text).toContain('2 分钟')
    const rate = describeTleReasons({ retryAfterS: 1800 })
    const item = rate.items.find((i) => i.code === 'worker-retry-after')
    expect(item).toBeTruthy()
    expect(item.text).toContain('30 分钟')
    expect(item.text).toContain('强制刷新')
    expect(item.text).not.toMatch(/Retry-After/i)
  })

  it('tleStatusCopy 来源说明区分 X-Cache MISS（本次回源）与 HIT / 快照兜底', () => {
    const base = { count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3, tleStatus: 'fresh', tleSource: 'worker' }
    const miss = tleStatusCopy({ ...base, workerCache: 'MISS' })
    expect(miss.sourceLabel).toBe('数据来源：Worker 服务（本次回源）')
    const hit = tleStatusCopy({ ...base, workerCache: 'HIT', sourceNotes: ['worker-cache-hit'] })
    expect(hit.sourceLabel).toBe('数据来源：Worker 服务')
    const snapshot = tleStatusCopy({ ...base, workerCache: 'MISS', sourceNotes: ['worker-source-snapshot'] })
    expect(snapshot.sourceLabel).toContain('站点构建快照兜底')
    expect(snapshot.sourceLabel).not.toContain('本次回源')
  })

  it('Retry-After 门控纯函数：窗口内停止自动加载，窗口后恢复；缺失/非法不拖延', () => {
    const until = retryAfterUntil(NOW, 1800)
    expect(until).toBe(NOW + 1_800_000)
    // 自动加载门控（!isRetryDeferred）：窗口内为 false，到点后恢复 true
    const autoLoadAllowed = (now) => !isRetryDeferred(now, until)
    expect(isRetryDeferred(NOW, until)).toBe(true)
    expect(isRetryDeferred(NOW + 1_799_999, until)).toBe(true)
    expect(isRetryDeferred(NOW + 1_800_000, until)).toBe(false)
    expect(autoLoadAllowed(NOW)).toBe(false)
    expect(autoLoadAllowed(NOW + 1_799_999)).toBe(false)
    expect(autoLoadAllowed(NOW + 1_800_000)).toBe(true)
    expect(autoLoadAllowed(NOW + 5_000_000)).toBe(true)
    expect(retryAfterUntil(NOW, null)).toBeNull()
    expect(retryAfterUntil(NOW, 0)).toBeNull()
    expect(retryAfterUntil(NOW, 'bad')).toBeNull()
    expect(isRetryDeferred(NOW, null)).toBe(false)
    expect(isRetryDeferred(NOW, 0)).toBe(false)
  })

  it('fetchList 错误保留 Retry-After 秒数（含跨年回退后的最终错误）', async () => {
    const headers = { get: (k) => (String(k).toLowerCase() === 'retry-after' ? '1800' : null) }
    const fetchStub = vi.fn(async () => ({ ok: false, status: 503, headers, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchStub)
    try {
      let caught = null
      try { await fetchList() } catch (e) { caught = e }
      expect(caught).toBeTruthy()
      expect(caught.retryAfterS).toBe(1800)
      expect(fetchStub.mock.calls.length).toBeGreaterThanOrEqual(2)
    } finally {
      vi.unstubAllGlobals()
    }
    // 逐源回退时，只有首个 URL 返回 Retry-After，后续错误没有该头也不能丢
    let call = 0
    const firstOnly = vi.fn(async () => {
      call += 1
      return {
        ok: false, status: 503,
        headers: { get: (k) => (call === 1 && String(k).toLowerCase() === 'retry-after' ? '1800' : null) },
        json: async () => ({}),
      }
    })
    vi.stubGlobal('fetch', firstOnly)
    try {
      let caught = null
      try { await fetchList() } catch (e) { caught = e }
      expect(caught).toBeTruthy()
      expect(caught.retryAfterS).toBe(1800)
      expect(firstOnly.mock.calls.length).toBeGreaterThanOrEqual(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('详情源 fetchFirst 错误保留 Retry-After 秒数（逐源回退不丢首个源的等待头）', async () => {
    let call = 0
    const detailFetch = vi.fn(async () => {
      call += 1
      return {
        ok: false, status: 503,
        headers: { get: (k) => (call === 1 && String(k).toLowerCase() === 'retry-after' ? '1800' : null) },
        json: async () => ({}),
      }
    })
    vi.stubGlobal('fetch', detailFetch)
    try {
      let caught = null
      try { await fetchFirst(['https://a.invalid/detail', 'https://b.invalid/detail']) } catch (e) { caught = e }
      expect(caught).toBeTruthy()
      expect(caught.retryAfterS).toBe(1800)
      expect(detailFetch.mock.calls.length).toBe(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('useTyphoons / useSatellites 自动加载经过 Retry-After 门控（手动刷新可绕过），X-Cache 契约保留', () => {
    // 与上面的门控行为断言配合：这里只检查 hook 真的把门控接进自动加载路径
    const typhoons = read('src/hooks/useTyphoons.js')
    expect(typhoons).toMatch(/if \(!manual && isRetryDeferred\(Date\.now\(\), retryUntilRef\.current\)\) return/)
    expect(typhoons).toMatch(/load\(\{ manual: true \}\)/)
    expect(typhoons).toMatch(/meta\.retryAfterS = Number\(e\.retryAfterS\)/)
    expect(typhoons).toMatch(/retryAfterS: null/)
    expect(typhoons).toMatch(/retryAfterS: normalizedRetry/)
    expect(typhoons).toMatch(/err\.retryAfterS = readWorkerHeaders\(r\.headers\)\.retryAfterS/)
    expect(typhoons).toMatch(/readWorkerHeaders\(r\.headers\)/)
    const sats = read('src/hooks/useSatellites.js')
    // 等待窗口内不立即请求，但按剩余时间排期到点自动重试（本会话不放弃）
    expect(sats).toMatch(/const waitMs = cache\.satcatRetryAt > 0 \? cache\.satcatRetryAt - Date\.now\(\) : 0/)
    expect(sats).toMatch(/if \(waitMs > 0\) \{[\s\S]*?scheduleRetry\(waitMs\)/)
    expect(sats).toMatch(/const retryAt = retryAfterUntil\(Date\.now\(\), retryAfterS\) \?\? 0/)
    expect(sats).toMatch(/cache\.satcatRetryAt = retryAt/)
    expect(sats).toMatch(/if \(retryAt > 0\) scheduleRetry\(retryAt - Date\.now\(\)\)/)
    expect(sats).toMatch(/retryTimer = setTimeout\(run,/)
    expect(sats).toMatch(/satcatError, satcatRetryAfterS/)
    expect(sats).toMatch(/err\.retryAfterS = readWorkerHeaders\(r\.headers\)\.retryAfterS/)
    expect(sats).toMatch(/fetch\(url, cache \? \{ signal: sig, cache \} : \{ signal: sig \}\)/)
    const flights = read('src/hooks/useFlights.js')
    expect(flights).toMatch(/readWorkerHeaders\(r\.headers\)/)
    expect(flights).toMatch(/cache: signals\.cache/)
    expect(flights).not.toMatch(/retryAfterS/)
    const loaderSrc = read('src/hooks/tleLoader.js')
    expect(loaderSrc).toMatch(/force \? NO_STORE : null/g)
    expect(sats).toContain('tleWorkerCache')
    expect(sats).toContain('tleWorkerStaleAgeMs')
    expect(sats).toContain('tleRetryAfterS')
  })

  it('TLE loader 收到 Retry-After 会进入至少该时长的退避，并随结果上报', async () => {
    const policy = { ...TLE_POLICY, REFRESH_MS: 60e3, WORKER_BACKOFF_MS: 1000, WORKER_BACKOFF_MAX_MS: 5000 }
    let t = NOW
    const routes = {
      '/data/active.tle': { text: catalog(NOW - 2 * DAY) },
      'https://api/tle': { error: '503', code: 'UPSTREAM_DEDUP', retryAfterS: 1800 },
      '/data/tle-meta.json': { text: metaJson(40) },
    }
    const calls = []
    const loader = createTleLoader({
      fetchText: async (url, opts = {}) => {
        calls.push({ url, opts })
        const r = routes[url]
        if (!r) throw new Error('404')
        if (r.error) {
          const e = new Error(r.error)
          e.code = r.code
          e.retryAfterS = r.retryAfterS
          throw e
        }
        return { text: r.text, status: 200 }
      },
      parse: (text, o) => parseTLE(text, o),
      now: () => t,
      policy,
      minRecords: 10,
      urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
    })
    const workerCalls = () => calls.filter((c) => c.url === 'https://api/tle').length
    const first = await loader.load({ force: true })
    expect(first.ok).toBe(true)
    expect(first.retryAfterS).toBe(1800)
    expect(first.sourceNotes).toContain('worker-upstream-dedup')
    expect(workerCalls()).toBe(1)

    // 超过指数退避上限 5s（且超过刷新窗口），但远未到 Retry-After 的 1800s → 继续退避
    t = NOW + 60_000
    const blocked = await loader.load()
    expect(blocked.fromCache).toBeFalsy()
    expect(blocked.sourceNotes).toContain('worker-backoff')
    expect(workerCalls()).toBe(1)

    // force 仍然可以强制重试
    const forced = await loader.load({ force: true })
    expect(workerCalls()).toBe(2)
    expect(forced.retryAfterS).toBe(1800)

    // 超过 Retry-After 后自动重试恢复
    t = NOW + 1900_000
    const recovered = await loader.load()
    expect(workerCalls()).toBe(3)
    expect(recovered.retryAfterS).toBe(1800)
  })
})

// ── 台风当年列表核实标记：无活跃台风 vs 往年回退 ──────────────────────────
describe('台风 currentYearOk / noActive 口径', () => {
  const yearOf = (url) => (url.includes('year=')
    ? Number(url.split('year=')[1])
    : Number((url.match(/(\d{4})\.json/) || [])[1]))
  const jsonRes = (data) => ({ ok: true, headers: { get: () => null }, json: async () => data })

  it('当年成功返回全部已停编（非空）→ meta.currentYearOk=true，origin 正确且保留 year/来源', async () => {
    const cur = new Date().getFullYear()
    const fetchStub = vi.fn(async (url) => jsonRes(
      yearOf(url) === cur ? [{ tfbh: `${cur}31`, name: '已停编台风', is_current: 0 }] : [],
    ))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(true)
      expect(meta.year).toBe(cur)
      expect(meta.via).toBe('direct')
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(true)
      expect(origin.year).toBe(cur)
      expect(origin.via).toBe('direct')
      expect(fetchStub.mock.calls.length).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年成功但空数组、回退上一年成功 → meta.currentYearOk=true，meta.year 仍为上一年', async () => {
    const cur = new Date().getFullYear()
    vi.stubGlobal('fetch', vi.fn(async (url) => jsonRes(
      yearOf(url) === cur ? [] : [{ tfbh: `${cur - 1}31`, name: '旧台风', is_current: 0 }],
    )))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(true)
      expect(meta.year).toBe(cur - 1)
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(true)
      expect(origin.year).toBe(cur - 1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年请求抛错、仅回退上一年成功 → meta.currentYearOk=false（origin 同步 false）', async () => {
    const cur = new Date().getFullYear()
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (yearOf(url) === cur) throw new Error('network down')
      return jsonRes([{ tfbh: `${cur - 1}31`, name: '旧台风', is_current: 0 }])
    }))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(cur - 1)
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      expect(origin.year).toBe(cur - 1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年直连 503 + Worker 200 返回上一年数组（X-Source: fallback）→ currentYearOk/origin 均 false，statusCopy 不声称当前无活跃台风', async () => {
    const cur = new Date().getFullYear()
    const workerRes = (data, source) => ({
      ok: true,
      headers: { get: (k) => (k.toLowerCase() === 'x-source' ? source : null) },
      json: async () => data,
    })
    const fetchStub = vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (year === cur) {
        // 当年直连 503；Worker 回退到上一年度并标 X-Source: fallback
        if (direct) return { ok: false, status: 503, headers: { get: () => null }, json: async () => null }
        return workerRes([{ tfbh: `${cur - 1}31`, name: '上一年台风', is_current: 0 }], 'fallback')
      }
      // 真正上一年请求也失败（408/503），确保只用当年 Worker 的 fallback 候选
      return { ok: false, status: 503, headers: { get: () => null }, json: async () => null }
    })
    vi.stubGlobal('fetch', fetchStub)
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(cur - 1)
      expect(meta.via).toBe('worker')
      expect(meta.source).toBe('fallback')
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      const copy = statusCopy('snapshot', {
        module: 'typhoon', origin: 'worker-fallback', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.detail).not.toContain('当前没有活跃台风')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年返回非空但全无效（如 [{error: maintenance}]）+ 上一年有效 → currentYearOk=false，不误判无活跃', async () => {
    const cur = new Date().getFullYear()
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (yearOf(url) === cur) return jsonRes([{ error: 'maintenance' }])
      return jsonRes([{ tfbh: `${cur - 1}31`, name: '旧台风', is_current: 0 }])
    }))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(false)
      expect(meta.year).toBe(cur - 1)
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.currentYearOk).toBe(false)
      expect(origin.year).toBe(cur - 1)
      const copy = statusCopy('snapshot', {
        module: 'typhoon', origin: 'direct', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).not.toContain('当前无活跃台风')
      expect(copy.detail).not.toContain('当前没有活跃台风')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('当年直连/主源空数组且上一年有效 → currentYearOk=true（不误判过去年列表）', async () => {
    const cur = new Date().getFullYear()
    const fetchStub = vi.fn(async (url) => jsonRes(
      yearOf(url) === cur ? [] : [{ tfbh: `${cur - 1}31`, name: '旧台风', is_current: 0 }],
    ))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list).toHaveLength(1)
      expect(meta.currentYearOk).toBe(true)
      expect(meta.year).toBe(cur - 1)
      expect(meta.via).toBe('direct')
      expect(fetchStub.mock.calls.length).toBe(2) // 当年空数组后仍回退上一年取历史
      expect(buildTyphoonOrigin(meta, {}).currentYearOk).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('链式 fallback：当年空数组已验证、上一年 Worker 回退到前年 → 真实年份 y-2 且保留 currentYearOk=true', async () => {
    const cur = new Date().getFullYear()
    const res = (data, headers = {}) => ({
      ok: true,
      headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
      json: async () => data,
    })
    const fail = { ok: false, status: 503, headers: { get: () => null }, json: async () => null }
    const fetchStub = vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (year === cur) return res([])
      // 上一年请求：直连失败，Worker 回退返回 y-2 数组
      if (direct) return fail
      return res([{ tfbh: `${cur - 2}31`, name: '前年台风', is_current: 0 }], { 'x-source': 'fallback' })
    })
    vi.stubGlobal('fetch', fetchStub)
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list[0].tfbh).toBe(`${cur - 2}31`)
      expect(meta.year).toBe(cur - 2)
      expect(meta.currentYearOk).toBe(true)
      expect(meta.source).toBe('fallback')
      const origin = buildTyphoonOrigin(meta, {})
      expect(origin.year).toBe(cur - 2)
      expect(origin.currentYearOk).toBe(true)
      // 当年核实为空回看往年：历史数据不是 live，但 noActive 可为真
      expect(typhoonListState(meta, list).source).toBe('history')
      const copy = statusCopy('snapshot', {
        module: 'typhoon', noActive: origin.currentYearOk === true,
      })
      expect(copy.headline).toContain('当前无活跃台风')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('链式 fallback：已有 y-1 候选时不被 y-2 候选覆盖；无 y-1 候选时 y-2 不标成 y-1', async () => {
    const cur = new Date().getFullYear()
    const res = (data, headers = {}) => ({
      ok: true,
      headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
      json: async () => data,
    })
    const fail = { ok: false, status: 503, headers: { get: () => null }, json: async () => null }
    const makeFetch = (mode) => vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (direct) return fail
      if (year === cur) {
        return res([{ tfbh: `${cur - 1}31`, name: 'y-1 候选', is_current: 0 }], { 'x-source': 'fallback' })
      }
      if (mode === 'with-y1') return res([{ tfbh: `${cur - 1}31`, name: 'y-1 候选', is_current: 0 }], { 'x-source': 'fallback' })
      return res([{ tfbh: `${cur - 2}31`, name: 'y-2 候选', is_current: 0 }], { 'x-source': 'fallback' })
    })
    // 1) 当年 fallback 给出 y-1；上一年请求又 fallback 到 y-2 → 必须保留 y-1 候选
    vi.stubGlobal('fetch', makeFetch('with-y1'))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list[0].tfbh).toBe(`${cur - 1}31`)
      expect(meta.year).toBe(cur - 1)
      expect(meta.currentYearOk).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
    // 2) 当年全部失败；上一年 Worker fallback 到 y-2 → 年份必须写 y-2，不能写成 y-1
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (direct) return fail
      if (year === cur) return fail
      return res([{ tfbh: `${cur - 2}31`, name: 'y-2 候选', is_current: 0 }], { 'x-source': 'fallback' })
    }))
    try {
      const meta = {}
      const list = await fetchList(null, meta)
      expect(list[0].tfbh).toBe(`${cur - 2}31`)
      expect(meta.year).toBe(cur - 2)
      expect(meta.currentYearOk).toBe(false)
      expect(buildTyphoonOrigin(meta, {}).year).toBe(cur - 2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('fetchList 候选返回合并 Retry-After（含成功头与累计错误取最大）', async () => {
    const cur = new Date().getFullYear()
    const res = (data, headers = {}) => ({
      ok: true,
      headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
      json: async () => data,
    })
    const fail = (retry) => ({
      ok: false, status: 503,
      headers: { get: (k) => (retry != null && String(k).toLowerCase() === 'retry-after' ? String(retry) : null) },
      json: async () => null,
    })
    // 候选带成功头 Retry-After: 120；此前/之后累计错误 30/1800 → 取最大 1800
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (year === cur) {
        if (direct) return fail(1800)
        return res([{ tfbh: `${cur - 1}31`, name: '旧', is_current: 0 }], { 'x-source': 'fallback', 'retry-after': '120' })
      }
      return fail(30)
    }))
    try {
      const meta = {}
      await fetchList(null, meta)
      expect(meta.year).toBe(cur - 1)
      expect(meta.retryAfterS).toBe(1800)
    } finally {
      vi.unstubAllGlobals()
    }
    // 错误累计 30，候选成功头 Retry-After: 120 → meta 取 120
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const year = yearOf(url)
      const direct = url.includes('istrongcloud')
      if (year === cur) {
        if (direct) return fail()
        return res([{ tfbh: `${cur - 1}31`, name: '旧', is_current: 0 }], { 'x-source': 'fallback', 'retry-after': '120' })
      }
      return fail(30)
    }))
    try {
      const meta = {}
      await fetchList(null, meta)
      expect(meta.year).toBe(cur - 1)
      expect(meta.retryAfterS).toBe(120)
    } finally {
      vi.unstubAllGlobals()
    }
    // fetchFirst 首源失败带 Retry-After: 1800、次源成功头带 60 → 成功 meta 合并为 1800
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      return call === 1 ? fail(1800) : res([{ ok: 1 }], { 'retry-after': '60' })
    }))
    try {
      const meta = {}
      const data = await fetchFirst(['https://a.invalid/list', 'https://b.invalid/list'], null, 1000, meta)
      expect(data).toHaveLength(1)
      expect(meta.retryAfterS).toBe(1800)
      expect(meta.via).toBe('worker')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('刷新失败保留旧台风数据时 origin.currentYearOk 置 false，保留旧 origin 其他字段/错误/wait', () => {
    const prev = {
      typhoons: [{ id: '202631' }],
      source: 'history',
      error: null,
      updatedAt: 123,
      retryAfterS: 15,
      origin: {
        via: 'worker', source: 'fallback', cache: 'HIT', stale: true, staleAgeMs: 1000,
        year: 2025, currentYearOk: true,
      },
    }
    const next = typhoonErrorState(prev, '刷新失败', 60)
    expect(next.typhoons).toBe(prev.typhoons)
    expect(next.source).toBe('history')
    expect(next.updatedAt).toBe(123)
    expect(next.error).toBe('刷新失败')
    expect(next.retryAfterS).toBe(60)
    expect(next.origin).toEqual({ ...prev.origin, currentYearOk: false })
    expect(next.origin.currentYearOk).toBe(false)
    // 原有错误/无 origin 也不抛
    const noOrigin = typhoonErrorState({ ...prev, origin: null }, 'x', null)
    expect(noOrigin.origin.currentYearOk).toBe(false)
    // 首次失败/演示态 → 演示数据
    const sample = typhoonErrorState({ typhoons: [], source: 'loading', origin: null }, 'x', 30)
    expect(sample.source).toBe('sample')
    expect(sample.typhoons).toHaveLength(1)
    expect(sample.error).toBe('x')
    expect(sample.retryAfterS).toBe(30)
  })

  it('source=live 严格门控：当年 verified + is_current===1；往年/未核实/当年为空回看均为 history', () => {
    const cur = new Date().getFullYear()
    const active = [{ tfbh: `${cur}31`, is_current: 1 }]
    const ended = [{ tfbh: `${cur}31`, is_current: 0 }]
    expect(typhoonListState({ year: cur, currentYearOk: true }, active, cur).source).toBe('live')
    expect(typhoonListState({ year: cur, currentYearOk: true }, ended, cur).source).toBe('history')
    // 往年数据即使 is_current===1 也不是实时
    expect(typhoonListState({ year: cur - 1, currentYearOk: true }, [{ tfbh: `${cur - 1}31`, is_current: 1 }], cur).source).toBe('history')
    expect(typhoonListState({ year: cur - 1, currentYearOk: false }, [{ tfbh: `${cur - 1}31`, is_current: 1 }], cur).source).toBe('history')
    // 当年未核实（fallback / 错误）不得 live
    expect(typhoonListState({ year: cur, currentYearOk: false }, active, cur).source).toBe('history')
    expect(typhoonListState({ year: cur }, active, cur).source).toBe('history')
    // 当年已验证为空、回看前年数据：history，但 currentYearOk 仍为 true（供 noActive 使用）
    const state = typhoonListState({ year: cur - 2, currentYearOk: true }, [{ tfbh: `${cur - 2}31`, is_current: 1 }], cur)
    expect(state.source).toBe('history')
    expect(state.current).toHaveLength(1)
    // 接线：load 使用 helper 计算 source，catch 使用 error helper
    const src = read('src/hooks/useTyphoons.js')
    expect(src).toMatch(/const \{ current, source \} = typhoonListState\(listMeta, all\)/)
    expect(src).toMatch(/setState\(\(s\) => typhoonErrorState\(s, e\.message, retryAfterS\)\)/)
    expect(src).toMatch(/typhoons, source, error: null/)
  })

  it('App 的 typhoon status 与 TyphoonPanel 兜底 statusCopy 都传 noActive（由 origin.currentYearOk === true 推导）', () => {
    expect(appSrc).toMatch(/typhoon: statusCopy[\s\S]{0,520}?noActive:\s*ty\.origin\?\.currentYearOk === true/)
    expect(appSrc).toMatch(/<TyphoonPanel[\s\S]{0,600}?noActive=\{ty\.origin\?\.currentYearOk === true\}/)
    const panelSrc = read('src/components/TyphoonPanel.jsx')
    expect(panelSrc).toMatch(/const effectiveNoActive[\s\S]{0,320}?origin\.currentYearOk === true/)
    expect(panelSrc).toMatch(/statusCopy\([\s\S]{0,620}?noActive:\s*effectiveNoActive/)
  })
})

// ── A-36 轮询暂停：模式切换与后台标签页 ───────────────────────────────
describe('A-36 非活动模块 / 后台标签页暂停轮询', () => {
  const eq = read('src/hooks/useEarthquakes.js')
  const ty = read('src/hooks/useTyphoons.js')

  it('useEarthquakes：enabled=false 直接跳过；document.hidden 不启动/不轮询；visibilitychange 启停并清理', () => {
    expect(eq).toMatch(/export function useEarthquakes\(range = 'day', enabled = true\)/)
    expect(eq).toMatch(/useEffect\(\(\) => \{\s*if \(!enabled\) return/)
    expect(eq).toMatch(/if \(document\.hidden\) return/)
    expect(eq).toMatch(/if \(!timer\) timer = setInterval\(\(\) => \{ if \(!document\.hidden\) load\(\) \}, POLL_MS\)/)
    expect(eq).toMatch(/const stop = \(\) => \{ if \(timer\) \{ clearInterval\(timer\); timer = null \} \}/)
    expect(eq).toMatch(/const onVisible = \(\) => \{ if \(document\.hidden\) stop\(\); else start\(\) \}/)
    expect(eq).toMatch(/document\.addEventListener\('visibilitychange', onVisible\)/)
    expect(eq).toMatch(/document\.removeEventListener\('visibilitychange', onVisible\)/)
    expect(eq).toMatch(/\}, \[enabled, load\]\)/)
  })

  it('useTyphoons：同样按 enabled 与 document.hidden 暂停 5 分钟轮询并清理', () => {
    expect(ty).toMatch(/export function useTyphoons\(enabled = true\)/)
    expect(ty).toMatch(/if \(!enabled\) return/)
    expect(ty).toMatch(/if \(document\.hidden\) return/)
    expect(ty).toMatch(/timer = setInterval\(\(\) => \{ if \(!document\.hidden\) load\(\) \}, 300000\)/)
    expect(ty).toMatch(/clearInterval\(timer\)/)
    expect(ty).toMatch(/document\.addEventListener\('visibilitychange', onVisible\)/)
    expect(ty).toMatch(/document\.removeEventListener\('visibilitychange', onVisible\)/)
    expect(ty).toMatch(/\}, \[enabled, load\]\)/)
  })

  it('App 只给当前模式启用对应轮询', () => {
    expect(appSrc).toMatch(/useEarthquakes\(quakeParams\.range, mode === 'quake'\)/)
    expect(appSrc).toMatch(/useTyphoons\(mode === 'typhoon'\)/)
    expect(read('src/hooks/useSatellites.js')).toMatch(/useSatellites\(enabled\)/)
    expect(appSrc).toMatch(/useShips\(mode === 'ship'/)
  })
})

// ── A-37 对比度令牌与检查脚本 ─────────────────────────────────────────
describe('A-37 模块色令牌与对比度脚本', () => {
  it('模块色只来自 tokens.css 的 --gp-mode-*，styles.css 三个上下文都指向令牌', () => {
    for (const mode of ['typhoon', 'quake', 'flight', 'satellite', 'ship']) {
      expect(tokensSrc, mode).toContain(`--gp-mode-${mode}:`)
      expect(tokensSrc, `${mode}-soft`).toContain(`--gp-mode-${mode}-soft:`)
      expect(tokensSrc, `${mode}-line`).toContain(`--gp-mode-${mode}-line:`)
      expect(stylesSrc, `app ${mode}`).toContain(`.app[data-mode="${mode}"]`)
      expect(stylesSrc, `panel ${mode}`).toContain(`.panel[data-mode="${mode}"]`)
    }
    expect(stylesSrc).not.toMatch(/--module:\s*#/)
    expect(stylesSrc).not.toMatch(/--module-soft:\s*#/)
    expect(stylesSrc).not.toMatch(/--module-line:\s*#/)
  })

  it('token 与微字号：--gp-text-3 / --gp-fs-micro 12px；源码不再有 9/10/11px 字号', () => {
    expect(tokensSrc).toMatch(/--gp-text-3:\s*#9aa7c0/i)
    expect(tokensSrc).toMatch(/--gp-fs-micro:\s*12px/)
    const srcFiles = [
      'src/styles.css', 'src/styles/tokens.css', 'src/components/ui/gp-ui.css', 'src/components/panels.css',
      'src/components/ui/PanelFrame.jsx',
    ]
    for (const f of srcFiles) {
      const text = read(f)
      expect(text, f).not.toMatch(/font-size:\s*(?:9|10|11)px/)
    }
  })

  it('check-contrast-tokens 实际运行通过：69/69、text-3 要求 4.5、五模块色全部纳入判定', () => {
    const run = spawnSync(process.execPath, ['scripts/check-contrast-tokens.mjs', '--json'], { cwd: here, encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0)
    const out = JSON.parse(run.stdout)
    expect(out.summary.checked).toBeGreaterThanOrEqual(69)
    expect(out.summary.failed).toBe(0)
    expect(out.summary.passed).toBe(out.summary.checked)
    const judged = out.results.filter((r) => !r.reported)
    expect(judged.every((r) => r.pass)).toBe(true)
    const text3 = judged.filter((r) => r.fgName === '--gp-text-3')
    expect(text3.length).toBeGreaterThanOrEqual(7)
    for (const r of text3) {
      expect(r.required).toBeGreaterThanOrEqual(4.5)
      expect(r.pass).toBe(true)
      expect(r.ratio).toBeGreaterThanOrEqual(4.5)
    }
    for (const mode of ['typhoon', 'quake', 'flight', 'satellite', 'ship']) {
      const rows = judged.filter((r) => String(r.fgName).includes(`--module(${mode})`))
      expect(rows.length, mode).toBeGreaterThanOrEqual(4)
      expect(rows.every((r) => r.pass)).toBe(true)
    }
  })

  it('对比度脚本真的会拦截回归：篡改模块色选择器或 text-3 亮度都会以非 0 退出', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gp-contrast-'))
    try {
      const copy = (rel) => {
        cpSync(path.join(here, rel), path.join(dir, rel))
      }
      copy('scripts/check-contrast-tokens.mjs')
      copy('src/styles.css')
      copy('src/styles/tokens.css')
      const run = () => spawnSync(process.execPath, ['scripts/check-contrast-tokens.mjs', '--quiet'], { cwd: dir, encoding: 'utf8' })

      const ok = run()
      expect(ok.status, ok.stderr || ok.stdout).toBe(0)

      // 1) 某一处上下文改回裸色值
      const stylesPath = path.join(dir, 'src/styles.css')
      const originalStyles = readFileSync(stylesPath, 'utf8')
      writeFileSync(stylesPath, originalStyles.replace(
        '.app[data-mode="quake"]     { --module: var(--gp-mode-quake);',
        '.app[data-mode="quake"]     { --module: #123456;'
      ))
      const drift = run()
      expect(drift.status).not.toBe(0)
      expect([1, 2]).toContain(drift.status)
      expect(drift.stdout + drift.stderr).toMatch(/--module|裸色值|未指向/)
      writeFileSync(stylesPath, originalStyles)

      // 2) text-3 压暗到不满足 4.5:1
      const tokensPath = path.join(dir, 'src/styles/tokens.css')
      const originalTokens = readFileSync(tokensPath, 'utf8')
      writeFileSync(tokensPath, originalTokens.replace('--gp-text-3: #9aa7c0;', '--gp-text-3: #3a4250;'))
      const dark = run()
      expect(dark.status).not.toBe(0)
      const darkJson = spawnSync(process.execPath, ['scripts/check-contrast-tokens.mjs', '--json'], { cwd: dir, encoding: 'utf8' })
      expect(darkJson.status).toBe(1)
      const parsed = JSON.parse(darkJson.stdout)
      expect(parsed.summary.failed).toBeGreaterThan(0)
      expect(parsed.results.some((r) => r.fgName === '--gp-text-3' && !r.pass)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── A-40 冗余编码 / 图例回退 / 状态模块 ───────────────────────────────
describe('A-40 冗余编码与图例状态', () => {
  it('altSize 随高度单调递增且各高度档给出不同图标大小；flightLayers 使用 altSize', () => {
    const sizes = [0, 3000, 6000, 9000, 12000].map((m) => altSize(m))
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThan(sizes[i - 1])
    expect(new Set(sizes).size).toBe(sizes.length)
    expect(altSize(null)).toBe(16)
    expect(altSize(20000)).toBe(altSize(12000))
    const flightSrc = read('src/layers/flightLayers.js')
    expect(flightSrc).toMatch(/altSize\(d\.altM\)/)
    const layers = buildFlightLayers({
      flights: [
        { hex: 'a', coord: [116, 40], altM: 1000, onGround: false, track: 0 },
        { hex: 'b', coord: [117, 40], altM: 9000, onGround: false, track: 0 },
        { hex: 'c', coord: [118, 40], altM: 9000, onGround: true, track: 0 },
      ],
      trails: new Map(), selectedHex: null, selectedRoute: null, center: [117, 40], onClick: () => {},
    })
    const planes = layers.find((l) => l.id === 'planes')
    expect(planes).toBeTruthy()
    const low = planes.props.getSize({ hex: 'a', altM: 1000, onGround: false })
    const high = planes.props.getSize({ hex: 'b', altM: 9000, onGround: false })
    expect(high).toBeGreaterThan(low)
    expect(planes.props.getSize({ hex: 'c', altM: 9000, onGround: true })).toBe(14)
    // 高空选中仍使用统一高亮尺寸（在层的 getSize 中检查 selectedHex）
    const selLayers = buildFlightLayers({
      flights: [{ hex: 'b', coord: [117, 40], altM: 9000, onGround: false, track: 0 }],
      trails: new Map(), selectedHex: 'b', selectedRoute: null, center: [117, 40], onClick: () => {},
    })
    const selPlanes = selLayers.find((l) => l.id === 'planes')
    expect(selPlanes.props.getSize({ hex: 'b', altM: 9000, onGround: false })).toBe(34)
  })

  it('船舶图标大小提供第二编码：按船型区分、速度模式随航速递增、选中高亮；updateTriggers 跟随模式', () => {
    const ships = [
      { id: '1', mmsi: 1, type: 'container', coord: [103, 1], bearing: 30, speedKnots: 0, country: 'A' },
      { id: '2', mmsi: 2, type: 'tug', coord: [104, 1], bearing: 60, speedKnots: 0, country: 'B' },
      { id: '3', mmsi: 3, type: 'unknown', coord: [105, 1], bearing: 90, speedKnots: 0, country: 'C' },
    ]
    const baseOpts = { ships, selected: null, colorBy: 'type', visibleTypes: {}, visibleCountries: new Set(), onClick: () => {}, zoom: 6, bounds: null, compact: false }
    const layers = buildShipLayers(baseOpts)
    const icon = layers.find((l) => l.id === 'ships')
    expect(icon).toBeTruthy()
    expect(icon.props.getSize(ships[0])).toBe(SHIP_TYPE_SIZES.container)
    expect(icon.props.getSize(ships[1])).toBe(SHIP_TYPE_SIZES.tug)
    expect(icon.props.getSize(ships[2])).toBe(SHIP_TYPE_SIZES.other)
    expect(new Set(Object.values(SHIP_TYPE_SIZES)).size).toBeGreaterThan(3)
    expect(icon.props.getAngle(ships[0])).toBe(-30)
    expect(icon.props.updateTriggers.getSize).toContain('type')

    const speedLayers = buildShipLayers({ ...baseOpts, colorBy: 'speed' })
    const speedIcon = speedLayers.find((l) => l.id === 'ships')
    const slow = speedIcon.props.getSize({ ...ships[0], speedKnots: 0 })
    const mid = speedIcon.props.getSize({ ...ships[0], speedKnots: 16 })
    const fast = speedIcon.props.getSize({ ...ships[0], speedKnots: 40 })
    expect(mid).toBeGreaterThan(slow)
    expect(fast).toBeGreaterThan(mid)
    expect(speedIcon.props.updateTriggers.getSize).toContain('speed')

    const selectedLayers = buildShipLayers({ ...baseOpts, selected: { id: '2' } })
    const selectedIcon = selectedLayers.find((l) => l.id === 'ships')
    expect(selectedIcon.props.getSize(ships[1])).toBe(34)
    expect(selectedIcon.props.updateTriggers.getSize).toContain('2')
  })

  it('地震按深度着色时 ≥70km 中深源有白色外圈；按震级着色时无该层', () => {
    const quakes = [
      { id: 'shallow', coord: [120, 20], depth: 10, mag: 5, time: 1 },
      { id: 'deep', coord: [121, 20], depth: 70, mag: 4, time: 2 },
      { id: 'deeper', coord: [122, 20], depth: 150, mag: 3, time: 3 },
    ]
    const depthLayers = buildQuakeLayers({ quakes, colorBy: 'depth', heatmap: false, onClick: () => {} })
    const rings = depthLayers.find((l) => l.id === 'quake-depth-rings')
    expect(rings).toBeTruthy()
    expect(rings.props.data.map((q) => q.id)).toEqual(['deep', 'deeper'])
    const magLayers = buildQuakeLayers({ quakes, colorBy: 'mag', heatmap: false, onClick: () => {} })
    expect(magLayers.find((l) => l.id === 'quake-depth-rings')).toBeUndefined()
  })

  it('heatmapState 模块：初始 idle、变更通知订阅者、相同值不通知、异常订阅者不影响其他、可重置', () => {
    resetHeatmapState()
    expect(getHeatmapLayerState()).toBe('idle')
    const seenA = []
    const seenB = []
    const offA = subscribeHeatmapLayerState((s) => { seenA.push(s); throw new Error('boom') })
    const offB = subscribeHeatmapLayerState((s) => seenB.push(s))
    setHeatmapLayerState('loading')
    setHeatmapLayerState('loading')
    setHeatmapLayerState('failed')
    expect(seenA).toEqual(['loading', 'failed'])
    expect(seenB).toEqual(['loading', 'failed'])
    offB()
    resetHeatmapState()
    expect(getHeatmapLayerState()).toBe('idle')
    expect(seenB).toEqual(['loading', 'failed'])
    expect(seenA.at(-1)).toBe('idle')
    offA()
    // 非法订阅者被忽略
    const offBad = subscribeHeatmapLayerState('not-a-fn')
    expect(typeof offBad).toBe('function')
    offBad()
    resetHeatmapState()
  })

  it('LazyHeatmapLayer 加载失败/成功时更新真实状态；Legend 订阅同一来源', () => {
    const quakeSrc = read('src/layers/quakeLayers.js')
    expect(quakeSrc).toMatch(/setHeatmapLayerState\('loading'\)/)
    expect(quakeSrc).toMatch(/setHeatmapLayerState\('ready'\)/)
    expect(quakeSrc).toMatch(/setHeatmapLayerState\('failed'\)/)
    const legendSrc = read('src/components/Legend.jsx')
    expect(legendSrc).toMatch(/import \{ useHeatmapLayerState \} from '\.\/ui\/hooks\.js'/)
    expect(legendSrc).toMatch(/const heatState = heatmapState \|\| liveHeatmapState/)
    expect(appSrc).toMatch(/if \(quakeParams\.heatmap && heatmapState !== 'failed'\) return null/)
    expect(appSrc).toContain('heatmapState={heatmapState}')
  })

  it('Legend 文案补齐颜色之外的第二编码（大小/形状/外圈）与宽度放宽', () => {
    const legendSrc = read('src/components/Legend.jsx')
    expect(legendSrc).toContain('颜色与图标大小均表示高度')
    expect(legendSrc).toContain('颜色/大小按星座分组')
    expect(legendSrc).toContain('图标大小 = 船型')
    expect(legendSrc).toContain('白色外圈 = 震源深度 ≥70 km')
    expect(legendSrc).toContain('热力回退')
    expect(legendSrc).toContain('loadingNote')
    expect(legendSrc).toContain('fallbackNote')
  })

  it('顶栏状态不再 22ch 截断；地图 canvas aria-label 中性化不提“左侧列表”', () => {
    expect(stylesSrc).toMatch(/\.updated\s*\{[^}]*max-width:\s*min\(38ch, 30vw\)/)
    expect(stylesSrc).not.toMatch(/\.updated\s*\{[^}]*max-width:\s*22ch/)
    expect(appSrc).not.toContain('左侧列表')
    expect(appSrc).toContain("'交互式地图：方向键平移，加号与减号缩放")
  })
})
