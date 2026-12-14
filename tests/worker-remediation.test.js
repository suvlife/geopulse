// Worker 侧独立验收回归(A-07 Worker 头 / A-09 / A-10 DO / A-11 Worker 预算 /
// A-31 TrailHub / A-34 /satcat 快照 / A-38 CORS)。
// 全部离线:注入内存 Cache、假 DO storage、假 WebSocket 与可控 fetch 桩;
// 不依赖任何远程服务,也不读取实施者的临时验证脚本。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as workerModule from '../worker/worker.js'
import { normalize } from '../src/hooks/useFlights.js'
import {
  AISHub, classifyAisFrame, aisErrorCategory, AIS_OPEN_TIMEOUT_MS,
  AIS_ERROR_CATEGORIES, AIS_DATA_KINDS, AIS_MESSAGE_TYPES,
} from '../worker/AISHub.js'
import {
  TrailHub, prepareTrailPlanes, sanitizeTrailPlanes, normalizeTrailCell, mergeTrailData,
  TRAIL_DAILY_WRITE_LIMIT, TRAIL_CELL_THROTTLE_MS, TRAIL_MAX_PLANES_PER_CELL,
  TRAIL_MAX_POINTS_PER_PLANE, TRAIL_RETENTION_MS, TRAIL_KV_TTL_SECONDS,
  TRAIL_HUB_OBJECT_NAME,
} from '../worker/TrailHub.js'

const worker = workerModule.default
const SECRET = '{{SECRET_worker_qa_fake_key}}'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const makeCache = () => {
  const store = new Map()
  return {
    store,
    api: {
      match: async (key) => {
        const hit = store.get(key.url)
        return hit ? hit.clone() : undefined
      },
      put: async (key, res) => { store.set(key.url, res.clone()) },
      delete: async (key) => store.delete(key.url),
    },
  }
}

const stubFetch = (handler) => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return calls
}

async function callWorker(path, { env = {}, cache = makeCache(), method = 'GET', headers = {} } = {}) {
  globalThis.caches = { default: cache.api }
  const pending = []
  const ctx = { waitUntil: (p) => { pending.push(p) } }
  const res = await worker.fetch(
    new Request(`https://geopulse-api.guofeng.me${path}`, { method, headers }),
    env,
    ctx
  )
  await Promise.allSettled(pending)
  return { res, pending, cache }
}

/* ── 假 DO storage / 假 WebSocket ─────────────────────────────── */
function makeDOState({ map = new Map(), failGet = null, failPut = null } = {}) {
  const alarms = []
  const state = {
    storage: {
      get: async (k) => {
        if (failGet && failGet(k)) throw new Error('do storage get failed')
        return map.get(k)
      },
      put: async (k, v) => {
        if (failPut && failPut(k, v)) throw new Error('do storage put failed')
        if (k && typeof k === 'object') {
          for (const [key, val] of Object.entries(k)) map.set(key, val)
        } else {
          map.set(k, v)
        }
      },
      delete: async (k) => { map.delete(k) },
      setAlarm: async (at) => { alarms.push(at) },
      deleteAlarm: async () => { alarms.length = 0 },
    },
    blockConcurrencyWhile: (fn) => { state.blocked = Promise.resolve(fn()) },
    waitUntil: (p) => { state.pending = Promise.resolve(p) },
    alarms,
    map,
  }
  return state
}

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = { open: [], message: [], close: [], error: [] }
    this.sent = []
    this.closeArgs = null
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, fn) { this.listeners[type].push(fn) }
  send(payload) { this.sent.push(payload) }
  close(code = 1000, reason = '') {
    this.closeArgs = [code, reason]
    if (this.readyState === 3) return
    this.readyState = 3
    for (const fn of this.listeners.close) fn({ code, reason })
  }
  async open() {
    this.readyState = 1
    for (const fn of this.listeners.open) await fn({})
  }
  async message(data) {
    for (const fn of this.listeners.message) await fn({ data })
  }
  error() {
    for (const fn of this.listeners.error) fn({})
  }
}

function makeClient() {
  return {
    sent: [],
    closed: [],
    readyState: 1,
    send(d) { this.sent.push(d) },
    close(code, reason) { this.closed.push([code, reason]) },
  }
}

let originalFetch
let originalCaches
let originalWebSocket
let logSpy
let warnSpy
let errorSpy

beforeEach(() => {
  originalFetch = globalThis.fetch
  originalCaches = globalThis.caches
  originalWebSocket = globalThis.WebSocket
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.caches = originalCaches
  globalThis.WebSocket = originalWebSocket
  FakeWebSocket.instances = []
  vi.restoreAllMocks()
})

const allLoggedText = () => JSON.stringify([
  ...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls,
])

/* ═══════════════════════════════════════════════════════════════
 * A-09 /ais/status 脱敏
 * ═══════════════════════════════════════════════════════════════ */
describe('A-09 AIS 状态脱敏', () => {
  it('sanitizeAisStatus 只保留显式白名单字段,lastError 仅允许稳定类别 + 时间戳', () => {
    const out = workerModule.sanitizeAisStatus({
      keyConfigured: true,
      clients: 3.9,
      connecting: false,
      retry: 2,
      reconnectInMs: 1000,
      upstream: 1,
      subscribed: true,
      msgEvents: 9,
      validMessages: 4,
      errorFrames: 5,
      invalidFrames: 1,
      decodeErrors: 2,
      consecutiveErrors: 5,
      firstType: 'string',
      lastError: { category: 'auth', at: 1700000000000.7 },
      lastMessageAt: 1700000001000,
      rawPayload: `{"error":"Invalid APIKey ${SECRET}"}`,
      subscription: { APIKey: SECRET },
      data: `x${SECRET}`,
      evil: SECRET,
    })
    const text = JSON.stringify(out)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('rawPayload')
    expect(text).not.toContain('subscription')
    expect(text).not.toContain('evil')
    expect(out.clients).toBe(3)
    expect(out.firstType).toBe('string')
    expect(out.lastError).toEqual({ category: 'auth', at: 1700000000000 })
    expect(Object.keys(out).sort()).toEqual([
      'clients', 'connecting', 'consecutiveErrors', 'decodeErrors', 'errorFrames',
      'firstType', 'invalidFrames', 'keyConfigured', 'lastError', 'lastMessageAt',
      'msgEvents', 'reconnectInMs', 'retry', 'subscribed', 'upstream', 'validMessages',
    ])
  })

  it('非法错误类别/非字符串 firstType 被丢弃而不是原样透传', () => {
    const out = workerModule.sanitizeAisStatus({
      lastError: { category: SECRET, at: 'leak', raw: SECRET },
      firstType: `object:${SECRET}`,
      upstream: 99,
      retry: -5,
    })
    expect(out.lastError).toBeNull()
    expect(out.firstType).toBeNull()
    expect(out.upstream).toBeNull()
    expect(out.retry).toBe(0)
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })

  it('AISHub /status 与 Worker /ais/status 在注入含 Key 错误帧后均不外泄原文', async () => {
    globalThis.WebSocket = FakeWebSocket
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()
    const ws = FakeWebSocket.instances.at(-1)
    await ws.open()
    await ws.message(JSON.stringify({ error: `Invalid APIKey ${SECRET} for subscription` }))

    // 1) DO /status 自身已脱敏
    const doRes = await hub.fetch(new Request('https://ais.internal/status'))
    const doBody = await doRes.json()
    expect(doRes.headers.get('Cache-Control')).toBe('no-store')
    expect(doBody.lastError.category).toBe('auth')
    expect(Number.isFinite(doBody.lastError.at)).toBe(true)
    expect(JSON.stringify(doBody)).not.toContain(SECRET)
    expect(doBody.errorFrames).toBe(1)
    expect(doBody.lastMessageAt).toBeNull()

    // 2) 即使 DO 未来多暴露了原始字段,Worker /ais/status 也会按白名单剥离
    const fakeHub = {
      idFromName: (name) => { expect(name).toBe('global-v5'); return 'id' },
      get: () => ({
        fetch: async () => Response.json({
          ...doBody,
          rawPayload: `{"error":"${SECRET}"}`,
          subscription: { APIKey: SECRET },
          lastError: { category: 'auth', at: 1700000000000, raw: SECRET },
        }),
      }),
    }
    const { res } = await callWorker('/ais/status', {
      env: { AIS_HUB: fakeHub, AIS_API_KEY: SECRET },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const text = await res.text()
    expect(text).not.toContain(SECRET)
    const body = JSON.parse(text)
    expect(body.keyConfigured).toBe(true)
    expect(body.lastError).toEqual({ category: 'auth', at: 1700000000000 })
    expect(body).not.toHaveProperty('rawPayload')
    expect(body).not.toHaveProperty('now')

    // 3) 日志同样不得打印 Key / 原始报文
    expect(allLoggedText()).not.toContain(SECRET)
  })

  it('Worker /ais/status:无 binding 返回 503,DO 异常/非 200 返回 502,均不缓存', async () => {
    let r = await callWorker('/ais/status', { env: {} })
    expect(r.res.status).toBe(503)
    expect((await r.res.json()).code).toBe('AIS_HUB_UNBOUND')
    expect(r.res.headers.get('Cache-Control')).toBe('no-store')

    r = await callWorker('/ais/status', {
      env: { AIS_HUB: { idFromName: () => 'id', get: () => ({ fetch: async () => new Response('bad', { status: 500 }) }) } },
    })
    expect(r.res.status).toBe(502)
    expect((await r.res.json()).code).toBe('AIS_STATUS_UNAVAILABLE')

    r = await callWorker('/ais/status', {
      env: { AIS_HUB: { idFromName: () => 'id', get: () => ({ fetch: async () => { throw new Error('boom') } }) } },
    })
    expect(r.res.status).toBe(502)
    expect((await r.res.json()).code).toBe('AIS_STATUS_UNAVAILABLE')
    expect(r.res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('aisErrorCategory 把上游错误映射为稳定类别且返回值不含任何原文', () => {
    expect(aisErrorCategory(`Invalid APIKey ${SECRET}`)).toBe('auth')
    expect(aisErrorCategory(`403 forbidden ${SECRET}`)).toBe('auth')
    expect(aisErrorCategory('too many concurrent connections')).toBe('rate_limit')
    expect(aisErrorCategory('socket timed out')).toBe('timeout')
    expect(aisErrorCategory('ETIMEDOUT')).toBe('timeout')
    expect(aisErrorCategory('network unavailable')).toBe('network')
    expect(aisErrorCategory(`weird failure ${SECRET}`)).toBe('upstream')
    for (const t of [`Invalid APIKey ${SECRET}`, SECRET]) {
      expect(AIS_ERROR_CATEGORIES).toContain(aisErrorCategory(t))
    }
  })
})

/* ═══════════════════════════════════════════════════════════════
 * A-10 AIS 错误帧状态机(DO 侧)
 * ═══════════════════════════════════════════════════════════════ */
describe('A-10 AIS 帧分类与 DO 错误帧状态机', () => {
  const posFrame = (over = {}) => JSON.stringify({
    MessageType: 'PositionReport',
    Message: { PositionReport: { UserID: 412345678, Latitude: 31, Longitude: 121, ...over } },
  })

  it('classifyAisFrame 区分 valid / error / invalid,且不携带原始报文', () => {
    expect(classifyAisFrame(posFrame())).toMatchObject({ kind: 'valid', messageType: 'PositionReport', pos: [121, 31] })
    expect(classifyAisFrame(JSON.stringify({
      MessageType: 'ShipStaticData',
      Message: { ShipStaticData: { UserID: 412345678, Name: 'EVER GIVEN' } },
    }))).toMatchObject({ kind: 'valid', messageType: 'ShipStaticData', pos: null })

    // 显式 error 帧
    const err = classifyAisFrame(JSON.stringify({ error: `Invalid APIKey ${SECRET}` }))
    expect(err).toEqual({ kind: 'error', category: 'auth' })
    expect(JSON.stringify(err)).not.toContain(SECRET)
    expect(classifyAisFrame(JSON.stringify({ error: 'rate limit exceeded' }))).toEqual({ kind: 'error', category: 'rate_limit' })
    // 无 MessageType 的纯错误对象
    expect(classifyAisFrame(JSON.stringify({ foo: 'bar' }))).toEqual({ kind: 'error', category: 'upstream' })
    // 非 JSON / 空 / 数组
    expect(classifyAisFrame('not json')).toEqual({ kind: 'invalid', category: 'decode' })
    expect(classifyAisFrame('')).toEqual({ kind: 'invalid', category: 'decode' })
    expect(classifyAisFrame('[1,2]')).toEqual({ kind: 'invalid', category: 'decode' })
    // 未知类型 / 缺 Message 体 / 缺 UserID / 越界哨兵 / (0,0)
    expect(classifyAisFrame(JSON.stringify({ MessageType: 'UnknownThing', Message: { UnknownThing: { UserID: 1 } } })).kind).toBe('invalid')
    expect(classifyAisFrame(JSON.stringify({ MessageType: 'PositionReport', Message: { PositionReport: { UserID: 1, Latitude: 1, Longitude: 2 } } })).kind).toBe('valid')
    expect(classifyAisFrame(JSON.stringify({ MessageType: 'PositionReport', Message: { PositionReport: { Latitude: 1, Longitude: 2 } } })).kind).toBe('invalid')
    expect(classifyAisFrame(JSON.stringify({ MessageType: 'PositionReport', Message: {} })).kind).toBe('invalid')
    expect(classifyAisFrame(posFrame({ Latitude: 91, Longitude: 181 })).kind).toBe('invalid')
    expect(classifyAisFrame(posFrame({ Latitude: 0, Longitude: 0 })).kind).toBe('invalid')
    // MMSI/UserID 必须为正数:与客户端 useShips 的 >0 口径一致,0/负数不得算有效帧
    expect(classifyAisFrame(posFrame({ UserID: 0 })).kind).toBe('invalid')
    expect(classifyAisFrame(posFrame({ UserID: -5 })).kind).toBe('invalid')
    // 订阅类型清单固定为 5 种
    expect(AIS_MESSAGE_TYPES).toEqual([
      'PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport',
      'ShipStaticData', 'StaticDataReport',
    ])
    expect(AIS_DATA_KINDS).toEqual(['string', 'arraybuffer', 'view', 'blob', 'other'])
  })

  it('错误帧:不广播、不刷新 lastMessageAt、计入失败、断开并进入退避;退避不可绕过;有效帧恢复', async () => {
    globalThis.WebSocket = FakeWebSocket
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()

    // 订阅成功不代表上游可用:retry 仍为 0 但 subscribed=true
    const ws1 = FakeWebSocket.instances.at(-1)
    await ws1.open()
    expect(hub.subscribed).toBe(true)
    expect(hub.retry).toBe(0)

    const beforeErr = Date.now()
    await ws1.message(JSON.stringify({ error: `Invalid APIKey ${SECRET}` }))
    expect(client.sent).toHaveLength(0)
    expect(hub.lastMessageAt).toBe(0)
    expect(hub.errorFrames).toBe(1)
    expect(hub.consecutiveErrors).toBe(1)
    expect(hub.lastError.category).toBe('auth')
    expect(hub.lastError.at).toBeGreaterThanOrEqual(beforeErr)
    expect(JSON.stringify(hub.lastError)).not.toContain(SECRET)
    // 断开 + 退避排程
    expect(ws1.readyState).toBe(3)
    expect(hub.upstream).toBeNull()
    expect(hub.retry).toBe(1)
    expect(hub.retryAt).toBeGreaterThan(Date.now())
    expect(state.alarms.length).toBeGreaterThan(0)
    expect(state.alarms.at(-1)).toBe(hub.retryAt)

    // 退避窗口内再次请求连接:不得新建上游 WebSocket
    const countBefore = FakeWebSocket.instances.length
    await hub.connectUpstream()
    expect(FakeWebSocket.instances.length).toBe(countBefore)

    // 退避状态持久化,重启恢复也不含原文
    const stored = await state.storage.get('ais:lastError')
    expect(stored).toEqual({ category: 'auth', at: hub.lastError.at })
    expect(JSON.stringify([...state.map.entries()])).not.toContain(SECRET)
    const hub2 = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    expect(hub2.retry).toBe(1)
    expect(hub2.retryAt).toBe(hub.retryAt)
    expect(hub2.lastError).toEqual({ category: 'auth', at: hub.lastError.at })
    expect(JSON.stringify(hub2.lastError)).not.toContain(SECRET)

    // alarm 到点重连:订阅成功本身仍不清零 retry
    await hub.alarm()
    expect(hub.retryAt).toBe(0)
    const ws2 = FakeWebSocket.instances.at(-1)
    expect(ws2).not.toBe(ws1)
    await ws2.open()
    expect(hub.subscribed).toBe(true)
    expect(hub.retry).toBe(1)

    // 第二次错误帧:退避次数递增(指数退避生效)
    const retryAtBefore = Date.now()
    await ws2.message(JSON.stringify({ error: 'rate limit exceeded' }))
    expect(hub.retry).toBe(2)
    expect(hub.retryAt).toBeGreaterThan(retryAtBefore)
    expect(hub.lastError.category).toBe('rate_limit')

    // 再次 alarm 重连后收到有效消息:广播、刷新 lastMessageAt、清零 retry/lastError、删除 alarm
    await hub.alarm()
    const ws3 = FakeWebSocket.instances.at(-1)
    await ws3.open()
    const validTs = Date.now()
    await ws3.message(posFrame())
    expect(client.sent).toHaveLength(1)
    expect(client.sent[0]).toBe(posFrame())
    expect(hub.validMessages).toBe(1)
    expect(hub.lastMessageAt).toBeGreaterThanOrEqual(validTs)
    expect(hub.retry).toBe(0)
    expect(hub.retryAt).toBe(0)
    expect(hub.lastError).toBeNull()
    expect(hub.consecutiveErrors).toBe(0)
    expect(state.alarms).toHaveLength(0)

    // 旧连接迟到的消息不得影响新连接状态
    const validBefore = hub.validMessages
    await ws1.message(posFrame())
    expect(hub.validMessages).toBe(validBefore)
    expect(client.sent).toHaveLength(1)
  })

  it('嵌套 error 帧(Message[type].error / 缺 MessageType)归为 error 并提取原因,不计 invalid', async () => {
    const nestedKnown = JSON.stringify({
      MessageType: 'PositionReport',
      Message: { PositionReport: { error: `Invalid APIKey ${SECRET}` } },
    })
    expect(classifyAisFrame(nestedKnown)).toEqual({ kind: 'error', category: 'auth' })
    expect(JSON.stringify(classifyAisFrame(nestedKnown))).not.toContain(SECRET)

    const nestedNoType = JSON.stringify({
      Message: { PositionReport: { error: 'rate limit exceeded' } },
    })
    expect(classifyAisFrame(nestedNoType)).toEqual({ kind: 'error', category: 'rate_limit' })

    const nestedObject = JSON.stringify({
      MessageType: 'PositionReport',
      Message: { PositionReport: { error: { code: 'ETIMEDOUT' } } },
    })
    expect(classifyAisFrame(nestedObject)).toEqual({ kind: 'error', category: 'timeout' })

    // 含合法 UserID/坐标但同时含嵌套 error 的消息也必须是 error(auth),不能当 valid
    const nestedWithFields = JSON.stringify({
      MessageType: 'PositionReport',
      Message: {
        PositionReport: {
          UserID: 412345678, Latitude: 31, Longitude: 121,
          error: `Invalid APIKey ${SECRET}`,
        },
      },
    })
    expect(classifyAisFrame(nestedWithFields)).toEqual({ kind: 'error', category: 'auth' })

    // 正常帧分类不受影响
    expect(classifyAisFrame(posFrame())).toMatchObject({ kind: 'valid', messageType: 'PositionReport' })

    // DO 计数:嵌套错误归 errorFrames,不计 invalidFrames,不广播、不刷新 lastMessageAt 并立即断开
    globalThis.WebSocket = FakeWebSocket
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()
    const ws = FakeWebSocket.instances.at(-1)
    await ws.open()
    await ws.message(posFrame())
    expect(client.sent).toHaveLength(1)
    const lastGood = hub.lastMessageAt
    expect(lastGood).toBeGreaterThan(0)
    await ws.message(nestedWithFields)
    expect(client.sent).toHaveLength(1)
    expect(hub.lastMessageAt).toBe(lastGood)
    expect(hub.errorFrames).toBe(1)
    expect(hub.invalidFrames).toBe(0)
    expect(hub.lastError.category).toBe('auth')
    expect(hub.upstream).toBeNull()
    expect(ws.readyState).toBe(3)
    expect(hub.retry).toBe(1)
    expect(JSON.stringify(hub.lastError)).not.toContain(SECRET)
  })

  it('结构损坏帧连续 3 条才断开;期间不广播、不刷新 lastMessageAt', async () => {
    globalThis.WebSocket = FakeWebSocket
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const client = makeClient()
    hub.clients.add(client)
    hub.clientBox.set(client, null)
    await hub.connectUpstream()
    const ws = FakeWebSocket.instances.at(-1)
    await ws.open()
    await ws.message(posFrame())
    expect(client.sent).toHaveLength(1)
    const lastGood = hub.lastMessageAt
    expect(lastGood).toBeGreaterThan(0)

    await sleep(2)
    for (let i = 1; i <= 2; i++) {
      await ws.message('not json')
      expect(hub.invalidFrames).toBe(i)
      expect(hub.upstream).toBe(ws) // 尚未断开
      expect(hub.lastMessageAt).toBe(lastGood)
      expect(client.sent).toHaveLength(1)
    }
    await ws.message('also not json')
    expect(hub.invalidFrames).toBe(3)
    expect(hub.upstream).toBeNull()
    expect(ws.readyState).toBe(3)
    expect(hub.retry).toBe(1)
    expect(hub.lastMessageAt).toBe(lastGood)
    expect(client.sent).toHaveLength(1)
    expect(hub.lastError.category).toBe('decode')

    // 重连后,越界哨兵坐标的帧仍不得广播或刷新 lastMessageAt
    await hub.alarm()
    const ws2 = FakeWebSocket.instances.at(-1)
    await ws2.open()
    const before = hub.lastMessageAt
    await ws2.message(posFrame({ Latitude: 91, Longitude: 181 }))
    expect(hub.lastMessageAt).toBe(before)
    expect(client.sent).toHaveLength(1)
    expect(hub.consecutiveErrors).toBeGreaterThan(0)
  })
})

/* ═══════════════════════════════════════════════════════════════
 * A-31 TrailHub 航迹预算与串行
 * ═══════════════════════════════════════════════════════════════ */
describe('A-31 TrailHub 纯函数契约', () => {
  it('prepareTrailPlanes:过滤非法 hex/坐标,按距离排序,最多 150 架,alt 归一化', () => {
    const planes = [
      { hex: 'abc123', lat: 31, lon: 121, alt_baro: 30000, dst: 5 },
      { hex: 'def456', lat: 31.2, lon: 121.2, alt_baro: 'ground', dst: 1 },
      { hex: 'bad', lat: 1, lon: 2, alt_baro: 100, dst: 0 },
      { hex: 'aaa111', lat: 91, lon: 121, alt_baro: 100, dst: 0 },
      { hex: 'bbb222', lat: 31, lon: 181, alt_baro: 100, dst: 0 },
      { hex: 'ccc333', lat: 31, lon: 121, dst: 2 },
    ]
    const out = prepareTrailPlanes(planes)
    expect(out).toEqual([
      ['def456', 121.2, 31.2, 'ground'],
      ['ccc333', 121, 31, null],
      ['abc123', 121, 31, 30000],
    ])
    const many = Array.from({ length: 300 }, (_, i) => ({
      hex: `a${i.toString(16).padStart(5, '0')}`, lat: 1, lon: 2, alt_baro: i, dst: i,
    }))
    expect(prepareTrailPlanes(many)).toHaveLength(TRAIL_MAX_PLANES_PER_CELL)
    expect(prepareTrailPlanes(many)[0][0]).toBe('a00000')
  })

  it('sanitizeTrailPlanes / normalizeTrailCell 拒绝不受信输入', () => {
    expect(sanitizeTrailPlanes([
      ['abc123', 121, 31, 30000],
      ['nothex', 1, 2, 3],
      ['abc123', 121, 91, 3],
      ['abc123', 181, 31, 3],
      ['short'],
      ...Array.from({ length: 200 }, (_, i) => [`b${i.toString(16).padStart(5, '0')}`, 2, 1, 1]),
    ])).toHaveLength(TRAIL_MAX_PLANES_PER_CELL)
    expect(normalizeTrailCell('31,121')).toBe('31,121')
    expect(normalizeTrailCell('31.5,-121')).toBe('31.5,-121')
    for (const bad of ['31', '31,121,5', 'a,b', 'x', '91,121', '31,181', null, 123, '1,'.repeat(30)]) {
      expect(normalizeTrailCell(bad), String(bad)).toBeNull()
    }
  })

  it('mergeTrailData:保留 6h 内旧点、限制 60 点/机、过滤非法旧键、不超过 150 架', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const sec = Math.round(now / 1000)
    const existing = {
      updated: now - 2 * 3600e3,
      planes: {
        aaaaaa: Array.from({ length: 70 }, (_, i) => [sec - 1000 + i, 1, 2, 3]),
        cccccc: [
          [sec - 6 * 3600 - 1, 1, 2, 3], // 刚好超过 6h → 删除(严格 > cutoff)
          [sec - 6 * 3600 + 1, 1, 2, 3], // 6h 内 → 保留
          [sec - 100, 1, 2, 3],
        ],
        bbbbbb: [[sec - 7 * 3600, 1, 2, 3]], // 全过期 → 整个机号删除
        nothex: [[sec - 10, 1, 2, 3]],
        __proto__: [[sec - 10, 1, 2, 3]],
      },
    }
    const merged = mergeTrailData(existing, [['newfir', 121.23456, 31.23456, 30000]], now)
    expect(Object.hasOwn(merged.planes, 'bbbbbb')).toBe(false)
    expect(Object.hasOwn(merged.planes, 'nothex')).toBe(false)
    expect(Object.hasOwn(merged.planes, '__proto__')).toBe(false)
    expect(merged.planes.aaaaaa).toHaveLength(TRAIL_MAX_POINTS_PER_PLANE)
    expect(merged.planes.aaaaaa[0][0]).toBe(sec - 990) // 70 点裁到最近 60 点
    expect(merged.planes.aaaaaa.at(-1)[0]).toBe(sec - 931)
    expect(merged.planes.cccccc).toHaveLength(2)
    expect(merged.planes.cccccc[0][0]).toBe(sec - 6 * 3600 + 1) // 6h 外旧点已清理
    expect(merged.planes.newfir).toEqual([[sec, 121.235, 31.235, 9144]])
    expect(merged.updated).toBe(now)

    // 本批追加后总量 ≤150,新批优先,旧键按最近更新时间保留
    const old = {}
    for (let i = 0; i < 150; i++) {
      old[`a${i.toString(16).padStart(5, '0')}`] = [[sec - 100, 1, 2, 3]]
    }
    old.ffffff = [[sec + 100, 1, 2, 3]] // 未来时间戳的旧机号(更新时间更晚)应优先保留
    const batch = Array.from({ length: 10 }, (_, i) => [`b${i.toString(16).padStart(5, '0')}`, 2, 1, 100, ].slice(0, 4))
    // 注意 batch 元组格式 [hex, lon, lat, alt]
    const merged2 = mergeTrailData({ updated: now - 1e6, planes: old }, batch, now)
    const keys = Object.keys(merged2.planes)
    expect(keys).toHaveLength(150)
    for (const [hex] of batch) expect(merged2.planes[hex]).toBeTruthy()
    expect(merged2.planes.ffffff).toBeTruthy()
  })
})

describe('A-31 TrailHub Durable Object:串行、预算、节流、持久化', () => {
  const planes = [
    { hex: 'abc123', lat: 31, lon: 121, alt_baro: 30000, dst: 5 },
    { hex: 'def456', lat: 31.2, lon: 121.2, alt_baro: 'ground', dst: 1 },
    { hex: 'bad', lat: 91, lon: 121, dst: 0 },
  ]
  const prepared = prepareTrailPlanes(planes)

  const makeEnv = (opts = {}) => {
    const kv = new Map()
    const puts = []
    let inFlight = 0
    let maxInFlight = 0
    let failNextPut = opts.failNextPut || 0
    const stats = { gets: 0, puts: 0 }
    const env = {
      TRAILS: {
        get: async (key) => {
          stats.gets++
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (opts.getDelay) await sleep(opts.getDelay)
          inFlight--
          if (opts.failGet) throw new Error('kv get failed')
          const raw = kv.get(key)
          return raw ? JSON.parse(raw) : null
        },
        put: async (key, value, putOpts) => {
          stats.puts++
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (opts.putDelay) await sleep(opts.putDelay)
          inFlight--
          if (failNextPut > 0) {
            failNextPut--
            throw Object.assign(new Error('kv quota'), { name: 'QuotaError' })
          }
          kv.set(key, value)
          puts.push({ key, value, opts: putOpts })
        },
      },
    }
    return { env, kv, puts, stats, getMaxInFlight: () => maxInFlight }
  }

  const makeHub = async (storageOpts = {}, env = makeEnv().env) => {
    const state = makeDOState(storageOpts)
    const hub = new TrailHub(state, env)
    await state.blocked
    return { hub, state }
  }

  const record = async (hub, cell, batch = prepared, now = Date.now()) => {
    const res = await hub.fetch(new Request('https://trail-hub.internal/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cell, now, planes: batch }),
    }))
    return { status: res.status, body: await res.json() }
  }

  it('常量基线:800 写/天、600s/格、150 架/格、60 点/机、6h 保留与 TTL、单例名', () => {
    expect(TRAIL_DAILY_WRITE_LIMIT).toBe(800)
    expect(TRAIL_CELL_THROTTLE_MS).toBe(600000)
    expect(TRAIL_MAX_PLANES_PER_CELL).toBe(150)
    expect(TRAIL_MAX_POINTS_PER_PLANE).toBe(60)
    expect(TRAIL_RETENTION_MS).toBe(6 * 3600e3)
    expect(TRAIL_KV_TTL_SECONDS).toBe(6 * 3600)
    expect(TRAIL_HUB_OBJECT_NAME).toBe('global-trails')
    expect(workerModule.recordTrails).toBeTypeOf('function')
    expect(workerModule.TrailHub).toBe(TrailHub)
  })

  it('并发同格严格串行(get→merge→put 不交错),第二笔被 600s 节流拦截', async () => {
    const kvEnv = makeEnv({ getDelay: 12, putDelay: 12 })
    const state = makeDOState()
    const hub = new TrailHub(state, kvEnv.env)
    await state.blocked
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const [r1, r2] = await Promise.all([
      record(hub, '31,121', prepared, now),
      record(hub, '31,121', prepared, now),
    ])
    expect(kvEnv.getMaxInFlight()).toBe(1) // 若未串行,两个 get 会同时在飞
    expect(r1.status).toBe(200)
    expect(r1.body.wrote).toBe(2)
    expect(r2.body).toMatchObject({ ok: true, wrote: 0, skipped: 'throttle' })
    expect(kvEnv.stats.puts).toBe(1)
    const stored = JSON.parse(kvEnv.kv.get('trail:31,121'))
    expect(stored.updated).toBe(now)
    expect(stored.planes.abc123.at(-1).slice(1)).toEqual([121, 31, 9144])
    expect(stored.planes.def456.at(-1).slice(1)).toEqual([121.2, 31.2, 0])
    expect(stored.planes.bad).toBeUndefined()
    expect(kvEnv.puts[0].opts).toEqual({ expirationTtl: 21600 })
    expect(kvEnv.stats.puts).toBe(1)
    const realDay = new Date().toISOString().slice(0, 10)
    expect(hub.budget).toEqual({ day: realDay, writes: 1 })
    const persistedBudget = await state.storage.get('budget')
    expect(persistedBudget).toEqual({ day: realDay, writes: 1 })
    const meta = await state.storage.get('cell:31,121')
    expect(meta).toEqual({ updated: now })
  })

  it('不同格并发同样串行且各自写入;单例预算跨请求累计', async () => {
    const kvEnv = makeEnv({ getDelay: 8, putDelay: 8 })
    const state = makeDOState()
    const hub = new TrailHub(state, kvEnv.env)
    await state.blocked
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const results = await Promise.all([
      record(hub, '30,120', prepared, now),
      record(hub, '32,122', prepared, now),
      record(hub, '33,123', prepared, now),
    ])
    expect(kvEnv.getMaxInFlight()).toBe(1)
    expect(results.every((r) => r.body.ok === true && r.body.wrote === 2)).toBe(true)
    expect(kvEnv.stats.puts).toBe(3)
    expect(hub.budget).toEqual({ day: new Date().toISOString().slice(0, 10), writes: 3 })
  })

  it('600s 节流保存在 DO storage:即使 KV 读不到 updated 也不能绕过', async () => {
    const kvEnv = makeEnv()
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    // 旧 KV 里 updated 很旧(或缺失),但 DO storage 的 cell meta 刚刚写过
    kvEnv.kv.set('trail:31,121', JSON.stringify({
      updated: now - 700000,
      planes: { abc123: [[Math.round((now - 700000) / 1000), 121, 31, 9144]] },
    }))
    const storageMap = new Map([['cell:31,121', { updated: now - 1000 }]])
    const { hub, state } = await makeHub({ map: storageMap }, kvEnv.env)
    const r = await record(hub, '31,121', prepared, now)
    expect(r.body).toMatchObject({ ok: true, wrote: 0, skipped: 'throttle' })
    expect(kvEnv.stats.puts).toBe(0)
    // 超过 600s 后允许写入
    const r2 = await record(hub, '31,121', prepared, now + 600001)
    expect(r2.body.ok).toBe(true)
    expect(r2.body.wrote).toBe(2)
    expect(state.storage.get).toBeTypeOf('function')
  })

  it('预算先预扣:KV 写失败不返还、队列继续可处理后续请求,失败可观测且不打印机号', async () => {
    const kvEnv = makeEnv({ failNextPut: 1 })
    const state = makeDOState()
    const hub = new TrailHub(state, kvEnv.env)
    await state.blocked
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const r1 = await record(hub, '31,121', prepared, now)
    expect(r1.body).toMatchObject({ ok: false, wrote: 0, skipped: 'kv_write_failed' })
    expect(hub.stats.kvWriteErrors).toBe(1)
    expect(hub.budget.writes).toBe(1) // 预扣不返还
    expect(await state.storage.get('budget')).toEqual({ day: new Date().toISOString().slice(0, 10), writes: 1 })
    expect(await state.storage.get('cell:31,121')).toBeUndefined() // 失败不写节流 meta
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('abc123')

    const r2 = await record(hub, '32,122', prepared, now)
    expect(r2.body.ok).toBe(true)
    expect(hub.budget.writes).toBe(2)
    expect(hub.stats.writes).toBe(1)
  })

  it('每日预算耗尽后不再读/写 KV;跨 UTC 日自动重置;持久化预算重启后恢复', async () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const today = new Date().toISOString().slice(0, 10)

    // 已到 800:隔离预算,不触达 KV
    const kvEnv = makeEnv()
    const state = makeDOState({ map: new Map([['budget', { day: today, writes: TRAIL_DAILY_WRITE_LIMIT }]]) })
    const hub = new TrailHub(state, kvEnv.env)
    await state.blocked
    const r = await record(hub, '31,121', prepared, now)
    expect(r.body).toMatchObject({ ok: true, wrote: 0, skipped: 'budget' })
    expect(r.body.budget).toMatchObject({ day: today, writes: 800, limit: 800 })
    expect(kvEnv.stats.gets).toBe(0)
    expect(kvEnv.stats.puts).toBe(0)
    expect(hub.stats.skippedBudget).toBe(1)

    // 799:最后一次成功,随后尽;重启从持久化预算恢复
    const kvEnv2 = makeEnv()
    const state2 = makeDOState({ map: new Map([['budget', { day: today, writes: 799 }]]) })
    const hub2 = new TrailHub(state2, kvEnv2.env)
    await state2.blocked
    const r1 = await record(hub2, '31,121', prepared, now)
    expect(r1.body.ok).toBe(true)
    expect(r1.body.budget.writes).toBe(800)
    const r2 = await record(hub2, '32,122', prepared, now)
    expect(r2.body.skipped).toBe('budget')
    expect(kvEnv2.stats.puts).toBe(1)
    expect(await state2.storage.get('budget')).toEqual({ day: today, writes: 800 })

    // 昨天写满不封锁今天
    const kvEnv3 = makeEnv()
    const state3 = makeDOState({ map: new Map([['budget', { day: '2000-01-01', writes: 800 }]]) })
    const hub3 = new TrailHub(state3, kvEnv3.env)
    await state3.blocked
    const r3 = await record(hub3, '33,123', prepared, now)
    expect(r3.body.ok).toBe(true)
    expect(r3.body.budget).toEqual({ day: today, writes: 1, limit: 800 })
    expect(await state3.storage.get('budget')).toEqual({ day: today, writes: 1 })
  })

  it('预算读取/持久化失败时 fail-closed,拒绝写 KV', async () => {
    const kvEnv = makeEnv()
    // 读预算失败 → budgetLoadFailed
    const state1 = makeDOState({
      failGet: (k) => k === 'budget',
    })
    const hub1 = new TrailHub(state1, kvEnv.env)
    await state1.blocked
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const r1 = await record(hub1, '31,121', prepared, now)
    expect(r1.body).toMatchObject({ ok: false, wrote: 0, skipped: 'budget_unavailable' })
    expect(kvEnv.stats.puts).toBe(0)
    expect(hub1.stats.persistErrors).toBe(1)

    // 持久化预算失败 → 不继续写 KV
    const kvEnv2 = makeEnv()
    const state2 = makeDOState({ failPut: (k) => k === 'budget' })
    const hub2 = new TrailHub(state2, kvEnv2.env)
    await state2.blocked
    const r2 = await record(hub2, '31,121', prepared, now)
    expect(r2.body).toMatchObject({ ok: false, wrote: 0, skipped: 'budget_persist_failed' })
    expect(kvEnv2.stats.puts).toBe(0)
    expect(kvEnv2.stats.gets).toBe(1) // 先读了旧航迹,再预扣/持久化失败
    expect(hub2.stats.persistErrors).toBe(1)
  })

  it('KV 绑定缺失/读失败/非法请求分别返回稳定 skipped 或 400,不抛出', async () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const { hub: hubNoKv, state } = await makeHub({}, {})
    const r0 = await record(hubNoKv, '31,121', prepared, now)
    expect(r0.body).toMatchObject({ ok: false, skipped: 'kv_unbound' })

    const kvEnv = makeEnv({ failGet: true })
    const { hub: hubReadFail } = await makeHub({}, kvEnv.env)
    const r1 = await record(hubReadFail, '31,121', prepared, now)
    expect(r1.body).toMatchObject({ ok: false, skipped: 'kv_read_failed' })
    expect(hubReadFail.stats.kvReadErrors).toBe(1)
    expect(kvEnv.stats.puts).toBe(0)

    const badCell = await record(hubNoKv, 'not-a-cell', prepared, now)
    expect(badCell.status).toBe(400)
    const empty = await record(hubNoKv, '31,121', [], now)
    expect(empty.body).toMatchObject({ ok: true, wrote: 0, skipped: 'empty' })

    // /status 暴露预算与计数;其他路径 404
    const statusRes = await hubNoKv.fetch(new Request('https://trail-hub.internal/status'))
    const status = await statusRes.json()
    expect(status.limit).toBe(800)
    expect(status.stats).toMatchObject({ records: expect.any(Number), writes: 0 })
    expect((await hubNoKv.fetch(new Request('https://trail-hub.internal/nope'))).status).toBe(404)

    // 旧 KV 数据兼容:成功写入后仍能读到旧格式的 planes 结构
    const kvEnv2 = makeEnv()
    const sec = Math.round(now / 1000)
    kvEnv2.kv.set('trail:35,125', JSON.stringify({
      updated: now - 2 * 3600e3,
      planes: {
        aaaaaa: [[sec - 6 * 3600 - 5, 1, 2, 3], [sec - 6 * 3600 + 5, 1, 2, 3], [sec - 1000, 1, 2, 3]],
        bbbbbb: [[sec - 7 * 3600, 1, 2, 3]],
      },
    }))
    const { hub: hubCompat } = await makeHub({}, kvEnv2.env)
    const r2 = await record(hubCompat, '35,125', prepared, now)
    expect(r2.body.ok).toBe(true)
    const stored = JSON.parse(kvEnv2.kv.get('trail:35,125'))
    expect(stored.planes.aaaaaa).toHaveLength(2)
    expect(stored.planes.bbbbbb).toBeUndefined()
    expect(stored.planes.abc123).toBeTruthy()
    expect(Object.keys(stored.planes).length).toBe(3)
    expect(state.storage).toBeTruthy()
  })
})

describe('A-31 Worker /flights 经 waitUntil 转发单例 TrailHub', () => {
  const CACHE_VERSION = 'v3'
  const flightBody = {
    ac: [
      { hex: 'abc123', flight: 'CA123', lat: 31, lon: 121, alt_baro: 30000, gs: 400, track: 90, seen_pos: 1, dst: 5 },
      { hex: 'def456', flight: 'MU456', lat: 31.2, lon: 121.2, alt_baro: 'ground', gs: 0, track: 0, seen_pos: 1, dst: 1 },
    ],
    source: 'adsb.lol',
  }

  it('主响应不被慢 DO 阻塞;单例名固定、最多 150 架、waitUntil 最终完成', async () => {
    const cache = makeCache()
    const names = []
    let hubCalls = 0
    let hubBody = null
    let release
    const gate = new Promise((r) => { release = r })
    const env = {
      TRAILS: { get: async () => null, put: async () => { throw new Error('worker must not write KV directly') } },
      TRAIL_HUB: {
        idFromName: (name) => { names.push(name); return `id:${name}` },
        get: () => ({
          fetch: async (url, init) => {
            hubCalls++
            expect(url).toBe('https://trail-hub.internal/record')
            hubBody = JSON.parse(init.body)
            await gate
            return Response.json({ ok: true })
          },
        }),
      },
    }
    stubFetch(async () => new Response(JSON.stringify(flightBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    globalThis.caches = { default: cache.api }
    const pending = []
    const settled = []
    const ctx = {
      waitUntil: (p) => {
        const i = pending.length
        pending.push(p)
        settled[i] = false
        Promise.resolve(p).then(() => { settled[i] = true })
      },
    }
    const res = await worker.fetch(new Request('https://geopulse-api.guofeng.me/flights?lat=31&lon=121&dist=250'), env, ctx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ac).toHaveLength(2)
    expect(body.now).toBeTypeOf('number')
    expect(pending.length).toBeGreaterThanOrEqual(2) // 缓存副本 + TrailHub 写入
    await Promise.resolve()
    await Promise.resolve()
    expect(settled.some((done) => done === false)).toBe(true) // 慢 DO 未完成,主响应已返回
    expect(hubCalls).toBe(1)
    expect(names).toEqual(['global-trails'])
    expect(hubBody.cell).toBe('31,121')
    expect(hubBody.planes).toEqual([
      ['def456', 121.2, 31.2, 'ground'],
      ['abc123', 121, 31, 30000],
    ])
    release()
    await Promise.allSettled(pending)
    expect(settled.every(Boolean)).toBe(true)

    // 第二次命中边缘缓存:不再回源、不再触发 DO 写入,timestamp 保留服务端抓取时刻
    const firstNow = body.now
    hubCalls = 0
    stubFetch(async () => { throw new Error('should not fetch on HIT') })
    const pending2 = []
    const res2 = await worker.fetch(
      new Request('https://geopulse-api.guofeng.me/flights?lat=31&lon=121&dist=250'),
      env,
      { waitUntil: (p) => { pending2.push(p) } }
    )
    await Promise.allSettled(pending2)
    expect(res2.status).toBe(200)
    expect(res2.headers.get('X-Cache')).toBe('HIT')
    expect(res2.headers.get('Cache-Control')).toBe('public, max-age=30')
    expect((await res2.json()).now).toBe(firstNow)
    expect(hubCalls).toBe(0)
    expect(cache.store.size).toBeGreaterThan(0)
    expect(CACHE_VERSION).toBe('v3')
  })

  it('最多 150 架:上游返回 300 架时 DO 只收到 150 架', async () => {
    const cache = makeCache()
    let hubBody = null
    const env = {
      TRAIL_HUB: {
        idFromName: () => 'id',
        get: () => ({
          fetch: async (_url, init) => { hubBody = JSON.parse(init.body); return Response.json({ ok: true }) },
        }),
      },
    }
    const ac = Array.from({ length: 300 }, (_, i) => ({
      hex: `a${i.toString(16).padStart(5, '0')}`, lat: 1, lon: 2, alt_baro: 1000, dst: i,
    }))
    stubFetch(async () => new Response(JSON.stringify({ ac, source: 'adsb.lol' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const { res } = await callWorker('/flights?lat=30&lon=120&dist=250', { env, cache })
    expect(res.status).toBe(200)
    expect(hubBody.planes).toHaveLength(150)
    expect(hubBody.planes[0][0]).toBe('a00000')
  })

  it('无 TRAIL_HUB 绑定时明确跳过且绝不无预算直写 KV;DO 抛错不影响主响应', async () => {
    const cache = makeCache()
    let legacyPuts = 0
    stubFetch(async () => new Response(JSON.stringify(flightBody), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', {
      cache,
      env: { TRAILS: { get: async () => null, put: async () => { legacyPuts++ } } },
    })
    expect(res.status).toBe(200)
    expect(legacyPuts).toBe(0)
    expect(warnSpy.mock.calls.flat().join(' ')).toMatch(/trail_hub_unbound|trail_hub/)

    const cache2 = makeCache()
    const { res: res2 } = await callWorker('/flights?lat=32&lon=122&dist=250', {
      cache: cache2,
      env: {
        TRAILS: { get: async () => null, put: async () => { legacyPuts++ } },
        TRAIL_HUB: { idFromName: () => 'id', get: () => ({ fetch: async () => { throw new Error('DO down') } }) },
      },
    })
    expect(res2.status).toBe(200)
    expect(legacyPuts).toBe(0)
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('trail_hub_error')
  })
})

describe('A-01 /flights X-Cache-Age 服务端缓存年龄', () => {
  const flightBody = {
    ac: [
      { hex: 'abc123', flight: 'CA123', lat: 31, lon: 121, alt_baro: 30000, gs: 400, track: 90, seen_pos: 1, dst: 5 },
    ],
    source: 'adsb.lol',
  }
  const cacheKeyFor = (u) => `https://cache.geopulse.internal/v3?u=${encodeURIComponent(u)}`

  it('MISS 响应 X-Cache-Age: 0,写入缓存的副本保存 X-Stored-At', async () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_800_000_000_000
      vi.setSystemTime(t0)
      const cache = makeCache()
      stubFetch(async () => new Response(JSON.stringify(flightBody), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Cache')).toBe('MISS')
      expect(res.headers.get('X-Cache-Age')).toBe('0')
      expect(res.headers.get('Access-Control-Expose-Headers')).toContain('X-Cache-Age')
      const body = await res.json()
      expect(body.now).toBe(t0)
      const key = cacheKeyFor('https://api.adsb.lol/v2/point/31/121/250')
      const cached = cache.store.get(key)
      expect(cached).toBeTruthy()
      expect(cached.headers.get('X-Stored-At')).toBe(String(t0))
      expect(cached.headers.get('X-Source')).toBe('adsb.lol')
    } finally {
      vi.useRealTimers()
    }
  })

  it('HIT 按 X-Stored-At 与 Worker 服务端时钟计算年龄,且不破坏响应体与既有头', async () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_800_000_000_000
      vi.setSystemTime(t0)
      const cache = makeCache()
      stubFetch(async () => new Response(JSON.stringify(flightBody), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
      const first = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(first.res.headers.get('X-Cache')).toBe('MISS')
      const firstBody = await first.res.json()

      // 180s 后命中边缘缓存:服务端日期已推进,响应体保持原抓取时刻
      vi.setSystemTime(t0 + 180_000)
      const calls = stubFetch(async () => { throw new Error('HIT must not refetch') })
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(calls).toHaveLength(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Cache')).toBe('HIT')
      expect(res.headers.get('X-Cache-Age')).toBe('180')
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=30')
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      expect(res.headers.get('Access-Control-Expose-Headers')).toContain('X-Cache-Age')
      const body = await res.json()
      expect(body).toEqual(firstBody)
      expect(body.now).toBe(t0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('HIT 旧缓存缺 X-Stored-At 时回退 body.now;两者都缺则为 0 并保留原响应体', async () => {
    vi.useFakeTimers()
    try {
      const now = 1_800_000_000_000
      vi.setSystemTime(now)
      const cache = makeCache()
      const key = cacheKeyFor('https://api.adsb.lol/v2/point/33/123/250')
      const legacyBody = {
        ac: [{ hex: 'abc123', lat: 33, lon: 123 }],
        source: 'adsb.fi',
        now: now - 180_000,
      }
      cache.store.set(key, new Response(JSON.stringify(legacyBody), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=180',
          'X-Source': 'adsb.fi',
        },
      }))
      const calls = stubFetch(async () => { throw new Error('HIT must not refetch') })
      const { res } = await callWorker('/flights?lat=33&lon=123&dist=250', { cache, env: {} })
      expect(calls).toHaveLength(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Cache')).toBe('HIT')
      expect(res.headers.get('X-Cache-Age')).toBe('180')
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=30')
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      expect(await res.json()).toEqual(legacyBody)

      // 更旧的缓存副本连 body.now 也没有:年龄回退为 0,响应体照常返回
      const cache2 = makeCache()
      const key2 = cacheKeyFor('https://api.adsb.lol/v2/point/34/124/250')
      const noNowBody = { ac: [], source: 'none' }
      cache2.store.set(key2, new Response(JSON.stringify(noNowBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30' },
      }))
      const { res: res2 } = await callWorker('/flights?lat=34&lon=124&dist=250', { cache: cache2, env: {} })
      expect(res2.status).toBe(200)
      expect(res2.headers.get('X-Cache')).toBe('HIT')
      expect(res2.headers.get('X-Cache-Age')).toBe('0')
      expect(await res2.json()).toEqual(noNowBody)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('A-31 wrangler 部署契约', () => {
  const toml = readFileSync(new URL('../worker/wrangler.toml', import.meta.url), 'utf8')
  it('声明 TRAIL_HUB 绑定与 v2 new_sqlite_classes,保留 v1 AISHub 与 TRAILS KV', () => {
    expect(toml).toMatch(/name\s*=\s*"AIS_HUB"[\s\S]*?class_name\s*=\s*"AISHub"/)
    expect(toml).toMatch(/name\s*=\s*"TRAIL_HUB"[\s\S]*?class_name\s*=\s*"TrailHub"/)
    expect(toml).toMatch(/tag\s*=\s*"v1"[\s\S]*?new_sqlite_classes\s*=\s*\["AISHub"\]/)
    expect(toml).toMatch(/tag\s*=\s*"v2"[\s\S]*?new_sqlite_classes\s*=\s*\["TrailHub"\]/)
    // 绑定顺序:每个 class 只出现一次
    expect([...toml.matchAll(/class_name\s*=\s*"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(['AISHub', 'TrailHub'])
    expect(toml).toMatch(/binding\s*=\s*"TRAILS"/)
    expect(toml).toMatch(/compatibility_date\s*=\s*"\d{4}-\d{2}-\d{2}"/)
  })
})

/* ═══════════════════════════════════════════════════════════════
 * A-34 /satcat 快照兜底 + A-07 浏览器 Cache-Control + A-38 CORS
 * ═══════════════════════════════════════════════════════════════ */
const SATCAT_CSV = (() => {
  const lines = ['OBJECT_NAME,OBJECT_ID,NORAD_CAT_ID,OBJECT_TYPE,OPS_STATUS_CODE,OWNER,LAUNCH_DATE,LAUNCH_SITE,DECAY_DATE,PERIOD,INCLINATION,APOGEE,PERIGEE']
  for (let i = 0; i < 3000; i++) {
    lines.push(`OBJECT-${i},1998-001A,${10000 + i},PAYLOAD,+,US,1998-01-01,AFETR,,92.88,51.64,420,410`)
  }
  return lines.join('\n') + '\n'
})()
const SATCAT_SNAPSHOT_URL = `${workerModule.DEFAULT_TLE_SNAPSHOT_ORIGIN}/data/satcat.csv`
const TLE_STATIONS_BODY = 'STATIONS TLE\n'.repeat(1200)

describe('A-34 /satcat 降级链', () => {
  it('主源成功:MISS + 新鲜缓存与 stale 副本各一份,契约头齐全', async () => {
    const cache = makeCache()
    const calls = stubFetch(async () => new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } }))
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('X-Source')).toBe('primary')
    expect(res.headers.get('X-Upstream-Name')).toBe('celestrak')
    expect(res.headers.get('Content-Type')).toContain('text/csv')
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=86400')
    expect((await res.text()).length).toBe(SATCAT_CSV.length)
    expect(calls.map((c) => c.url)).toEqual(['https://celestrak.org/pub/satcat.csv'])
    expect(cache.store.size).toBe(2)
    const cachedHeaders = [...cache.store.entries()].find(([k]) => !k.includes('stale=1'))[1].headers
    expect(cachedHeaders.get('X-Source')).toBe('primary')
    expect(cachedHeaders.get('X-Upstream-Name')).toBe('celestrak')
    expect(cachedHeaders.get('Cache-Control')).toBe('public, max-age=86400')
    const staleHeaders = [...cache.store.entries()].find(([k]) => k.includes('stale=1'))[1].headers
    expect(staleHeaders.get('X-Source')).toBe('primary')
    expect(staleHeaders.get('X-Upstream-Name')).toBe('celestrak')
  })

  it('主源失败 → 站点快照兜底:STALE + 来源头,只写 stale 副本不污染新鲜缓存', async () => {
    const cache = makeCache()
    const calls = stubFetch(async (url) => {
      if (url === 'https://celestrak.org/pub/satcat.csv') {
        return new Response('blocked', { status: 403, headers: { 'content-type': 'text/plain' } })
      }
      if (url === SATCAT_SNAPSHOT_URL) {
        return new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } })
      }
      throw new Error(`unexpected ${url}`)
    })
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Stale')).toBe('1')
    expect(res.headers.get('X-Source')).toBe('fallback')
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_HTTP')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.text()).length).toBe(SATCAT_CSV.length)
    expect(calls.map((c) => c.url)).toEqual(['https://celestrak.org/pub/satcat.csv', SATCAT_SNAPSHOT_URL])
    const keys = [...cache.store.keys()]
    expect(keys.some((k) => k.includes('stale=1'))).toBe(true)
    expect(keys.some((k) => !k.includes('stale=1'))).toBe(false)
    const stale = cache.store.get(keys.find((k) => k.includes('stale=1')))
    expect(stale.headers.get('X-Source')).toBe('fallback')
    expect(stale.headers.get('X-Upstream-Name')).toBe('snapshot')
  })

  it('主源 5xx 会按计划重试,随后仍回退快照', async () => {
    const cache = makeCache()
    const calls = stubFetch(async (url) => {
      if (url.includes('celestrak.org/pub/satcat.csv')) return new Response('bad', { status: 522 })
      if (url === SATCAT_SNAPSHOT_URL) return new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } })
      throw new Error(`unexpected ${url}`)
    })
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_HTTP')
    expect(calls.filter((c) => c.url.includes('celestrak.org/pub/satcat.csv')).length)
      .toBe(workerModule.UPSTREAM['/satcat'].attempts)
    expect(calls.filter((c) => c.url === SATCAT_SNAPSHOT_URL).length).toBe(1)
  })

  it('主源返回大型 HTML 200 错误页:判 BAD_BODY,落快照 STALE 且不写新鲜缓存', async () => {
    const cache = makeCache()
    const html = '<html>' + 'x'.repeat(120000) + '</html>'
    const calls = stubFetch(async (url) => {
      if (url.includes('celestrak.org/pub/satcat.csv')) return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      if (url === SATCAT_SNAPSHOT_URL) return new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } })
      throw new Error(`unexpected ${url}`)
    })
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_BAD_BODY')
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(calls.filter((c) => c.url === SATCAT_SNAPSHOT_URL)).toHaveLength(1)
    expect([...cache.store.keys()].some((k) => !k.includes('stale=1'))).toBe(false)
  })

  it('双源失败但已有 stale 副本:200 STALE 且保留最近成功回源的 X-Source/X-Upstream-Name', async () => {
    const cache = makeCache()
    stubFetch(async () => new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } }))
    const first = await callWorker('/satcat', { cache })
    expect(first.res.status).toBe(200)
    expect(first.res.headers.get('X-Cache')).toBe('MISS')
    // 模拟新鲜缓存到期,只留 stale 副本
    cache.store.delete([...cache.store.keys()].find((k) => !k.includes('stale=1')))
    stubFetch(async () => new Response('down', { status: 403, headers: { 'content-type': 'text/plain' } }))
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Stale')).toBe('1')
    expect(res.headers.get('X-Source')).toBe('primary')
    expect(res.headers.get('X-Upstream-Name')).toBe('celestrak')
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_HTTP')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(Number(res.headers.get('X-Stale-Age'))).toBeGreaterThanOrEqual(0)
    expect((await res.text()).length).toBe(SATCAT_CSV.length)
  })

  it('旧版无来源头的 stale 副本被标为 stale(不伪造 primary/fallback)', async () => {
    const cache = makeCache()
    const key = 'https://cache.geopulse.internal/v3?u=' + encodeURIComponent('https://celestrak.org/pub/satcat.csv') + '&stale=1'
    cache.store.set(key, new Response(SATCAT_CSV, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'public, max-age=604800',
        'X-Stored-At': String(Date.now() - 5000),
      },
    }))
    stubFetch(async () => new Response('down', { status: 403, headers: { 'content-type': 'text/plain' } }))
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Source')).toBe('stale')
    expect(res.headers.get('X-Upstream-Name')).toBe('stale')
    expect(res.headers.get('X-Stale-Age')).toBe('5')
  })

  it('双源与快照均失败且无副本:502 + 稳定原因码,不返回假数据', async () => {
    const cache = makeCache()
    stubFetch(async (url) => {
      if (url === SATCAT_SNAPSHOT_URL) return new Response('nope', { status: 404 })
      return new Response('down', { status: 403, headers: { 'content-type': 'text/plain' } })
    })
    const { res } = await callWorker('/satcat', { cache })
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body.code).toBe('UPSTREAM_HTTP')
    expect(cache.store.size).toBe(0)
  })

  it('TLE_SNAPSHOT_ORIGIN 覆盖 /satcat 快照源;非法值回退默认站点', async () => {
    for (const [origin, expected] of [
      ['https://mirror.example.com/', 'https://mirror.example.com/data/satcat.csv'],
      ['http://insecure.example.com', `${workerModule.DEFAULT_TLE_SNAPSHOT_ORIGIN}/data/satcat.csv`],
      ['javascript:alert(1)', `${workerModule.DEFAULT_TLE_SNAPSHOT_ORIGIN}/data/satcat.csv`],
    ]) {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url === expected) return new Response(SATCAT_CSV, { status: 200, headers: { 'content-type': 'text/csv' } })
        return new Response('down', { status: 403, headers: { 'content-type': 'text/plain' } })
      })
      const { res } = await callWorker('/satcat', { cache, env: { TLE_SNAPSHOT_ORIGIN: origin } })
      expect(res.status).toBe(200)
      expect(calls.map((c) => c.url)).toContain(expected)
    }
  })

  it('导出独立的 satcat 预算与兜底计划(A-11/A-34 契约)', () => {
    expect(workerModule.UPSTREAM['/satcat']).toMatchObject({ timeoutMs: 30000, attempts: 2, retryDelayMs: 500, staleTtl: 604800 })
    expect(workerModule.SATCAT_FALLBACK_PLAN).toMatchObject({ timeoutMs: 12000, attempts: 1, staleTtl: 604800 })
    expect(workerModule.satcatWorstCaseMs()).toBe(72500)
    expect(workerModule.satcatWorstCaseMs()).toBe(
      workerModule.upstreamWorstCaseMs(workerModule.UPSTREAM['/satcat'])
      + workerModule.upstreamWorstCaseMs(workerModule.SATCAT_FALLBACK_PLAN)
    )
  })
})

describe('A-07 /tle 浏览器与边缘缓存头分离', () => {
  it('MISS:浏览器 no-cache,内部缓存副本仍 public, max-age=7200', async () => {
    const cache = makeCache()
    stubFetch(async () => new Response(TLE_STATIONS_BODY, {
      status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' },
    }))
    const { res } = await callWorker('/tle?group=stations', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('Cache-Control')).toBe('no-cache')
    const freshKey = [...cache.store.keys()].find((k) => !k.includes('stale=1'))
    const cached = cache.store.get(freshKey)
    expect(cached.headers.get('Cache-Control')).toBe('public, max-age=7200')
    expect(cached.headers.get('X-Source')).toBe('primary')
    // 浏览器副本的 no-cache 不影响 stale 副本与边缘 TTL
    const staleKey = [...cache.store.keys()].find((k) => k.includes('stale=1'))
    expect(cache.store.get(staleKey).headers.get('Cache-Control')).toBe('public, max-age=604800')
  })

  it('HIT:不再回源,浏览器仍 no-cache,边缘副本 TTL 保持 7200s', async () => {
    const cache = makeCache()
    const calls = stubFetch(async () => new Response(TLE_STATIONS_BODY, {
      status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' },
    }))
    await callWorker('/tle?group=stations', { cache })
    expect(calls).toHaveLength(1)
    stubFetch(async () => { throw new Error('HIT must not refetch') })
    const { res } = await callWorker('/tle?group=stations', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('HIT')
    expect(res.headers.get('Cache-Control')).toBe('no-cache')
    const cached = cache.store.get([...cache.store.keys()].find((k) => !k.includes('stale=1')))
    expect(cached.headers.get('Cache-Control')).toBe('public, max-age=7200')
  })

  it('快照兜底与 stale 响应保持 no-store(绝不冒充新鲜可缓存回源)', async () => {
    const cache = makeCache()
    stubFetch(async (url) => {
      if (url.includes('celestrak.org')) return new Response('down', { status: 403, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/data/active.tle')) {
        const { buildCatalog, bulkRecords, NOW, HOUR } = await import('./helpers/tleFixtures.js')
        return new Response(buildCatalog(bulkRecords({ count: 6000, baseMs: NOW - HOUR })), { status: 200, headers: { 'content-type': 'text/plain' } })
      }
      throw new Error(`unexpected ${url}`)
    })
    const { res } = await callWorker('/tle?group=active', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
    expect(res.headers.get('X-Source')).toBe('fallback')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect([...cache.store.keys()].some((k) => !k.includes('stale=1'))).toBe(false)
  })
})

describe('A-38 Worker CORS / Retry-After 契约与 A-11 Budget 导出', () => {
  it('CORS Expose-Headers 暴露 Retry-After 与全部 X-* 契约头;OPTIONS 带同名单', async () => {
    const { res } = await callWorker('/', { cache: makeCache() })
    const exposed = res.headers.get('Access-Control-Expose-Headers') || ''
    for (const h of ['X-Cache', 'X-Cache-Age', 'X-Source', 'X-Stale', 'X-Stale-Age', 'X-Upstream-Error', 'X-Upstream-Name', 'Retry-After']) {
      expect(exposed.split(',').map((s) => s.trim())).toContain(h)
    }
    const opt = await callWorker('/', { method: 'OPTIONS', cache: makeCache() })
    expect(opt.res.status).toBe(200)
    expect(opt.res.headers.get('Access-Control-Expose-Headers')).toBe(exposed)
    expect(opt.res.headers.get('Access-Control-Expose-Headers')).toContain('X-Cache-Age')
  })

  it('503 去重响应带 Retry-After: 1800 且可通过 CORS 读取', async () => {
    const cache = makeCache()
    stubFetch(async () => new Response('too many requests', { status: 403, headers: { 'content-type': 'text/plain' } }))
    const { res } = await callWorker('/tle?group=stations', { cache })
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1800')
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.json()).code).toBe('UPSTREAM_DEDUP')
  })

  it('Worker 对 /flights、/typhoon 的最坏预算导出与计划一致', async () => {
    expect(workerModule.UPSTREAM['/flights']).toMatchObject({ timeoutMs: 9000, attempts: 1 })
    expect(workerModule.UPSTREAM['/typhoon/list']).toMatchObject({ timeoutMs: 9000, attempts: 1 })
    expect(workerModule.UPSTREAM['/typhoon/detail']).toMatchObject({ timeoutMs: 9000, attempts: 1 })
    expect(workerModule.flightsWorstCaseMs()).toBe(18000)
    expect(workerModule.typhoonListWorstCaseMs()).toBe(18000)
    expect(workerModule.typhoonDetailWorstCaseMs()).toBe(9000)
    expect(workerModule.tleWorstCaseMs()).toBe(75500)
  })

  it('/flights 首次超时后第二窗口并行重试主源与备源:两个源都超时时共请求 3 次并返回 502', async () => {
    // 缩小预算以便快速触发真实超时路径(不改变 shipped 值)
    const original = workerModule.UPSTREAM['/flights'].timeoutMs
    workerModule.UPSTREAM['/flights'].timeoutMs = 30
    try {
      const cache = makeCache()
      const calls = stubFetch(async (url, init) => {
        await new Promise((_, reject) => {
          if (init?.signal?.aborted) return reject(init.signal.reason)
          init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      })
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(res.status).toBe(502)
      expect(calls).toHaveLength(3) // 主源首次 + 第二窗口的主源重试与备源
      expect(calls[0].url).toContain('api.adsb.lol')
      expect(calls[1].url).toContain('api.adsb.lol')
      expect(calls[2].url).toContain('opendata.adsb.fi')
      expect(calls.every((c) => c.init?.signal instanceof AbortSignal)).toBe(true)
      const body = await res.json()
      expect(body.error).toContain('adsb.lol')
      expect(body.error).toContain('adsb.fi')
      expect(cache.store.size).toBe(0) // 失败不写缓存
    } finally {
      workerModule.UPSTREAM['/flights'].timeoutMs = original
    }
  })

  it('Worker /typhoon/list 当年合法空数组 [] 返回 primary 200 并缓存,不请求上一年度', async () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_800_000_000_000
      vi.setSystemTime(t0)
      const cache = makeCache()
      const year = new Date().getUTCFullYear()
      const calls = stubFetch(async (url) => {
        if (url.endsWith(`/${year}.json`)) {
          return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`previous year must not be requested: ${url}`)
      })
      const first = await callWorker('/typhoon/list', { cache })
      expect(first.res.status).toBe(200)
      expect(first.res.headers.get('X-Source')).toBe('primary')
      expect(first.res.headers.get('X-Cache')).toBe('MISS')
      expect(await first.res.json()).toEqual([])
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toContain(`/${year}.json`)
      const cached = cache.store.values().next().value
      expect(cached?.headers.get('Cache-Control')).toBe('public, max-age=300')
      expect(cached?.headers.get('X-Source')).toBe('primary')
      expect(await cached.clone().json()).toEqual([])

      // 命中边缘缓存:不再回源,不请求上一年度
      const calls2 = stubFetch(async () => { throw new Error('HIT must not refetch') })
      const second = await callWorker('/typhoon/list', { cache })
      expect(second.res.status).toBe(200)
      expect(second.res.headers.get('X-Cache')).toBe('HIT')
      expect(second.res.headers.get('X-Source')).toBe('primary')
      expect(await second.res.json()).toEqual([])
      expect(calls2).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('Worker /typhoon/list 小错误对象仍判 bad body 并回退上一年度文件', async () => {
    const cache = makeCache()
    const year = new Date().getUTCFullYear()
    const calls = stubFetch(async (url) => {
      if (url.endsWith(`/${year}.json`)) {
        // 非数组小 JSON 仍必须被 minBytes 拒绝并回退
        return new Response(JSON.stringify({ error: 'maintenance' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith(`/${year - 1}.json`)) {
        const payload = Array.from({ length: 10 }, (_, i) => ({
          tfbh: `2025${String(i).padStart(2, '0')}`, name: `TYPHOON-${i}`, wind: 30 + i,
        }))
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected ${url}`)
    })
    const { res } = await callWorker('/typhoon/list', { cache })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('fallback')
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toMatch(/istrongcloud.*\/v2\/data\/complex\/\d+\.json$/)
    expect(calls[1].url).toContain(`/${year - 1}.json`)
    expect(calls.every((c) => c.init?.headers?.['User-Agent'])).toBe(true)
  })
})

/* ═══════════════════════════════════════════════════════════════
 * 航班回源修复:主源首次失败后第二窗口并行重试 + 备源
 * ═══════════════════════════════════════════════════════════════ */
describe('航班回源修复:第二窗口并行重试主源与备源', () => {
  const plane = (hex = 'abc123') => ({
    hex, flight: 'CA123', lat: 31, lon: 121, alt_baro: 30000, gs: 400, track: 90, seen_pos: 1,
  })
  const jsonRes = (ac) => new Response(JSON.stringify({ ac }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  const pendingUntilAbort = (init) => new Promise((_, reject) => {
    const signal = init?.signal
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
  })

  it('主源首次超时、主源重试成功且备源 403 → 200 X-Source=adsb.lol,请求主源两次+备源一次', async () => {
    vi.useFakeTimers()
    try {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('adsb.fi')) return Promise.resolve(new Response('forbidden', { status: 403 }))
        // 主源重试:第二窗口内 500ms 后成功;备源快速 403 不能抢先终止它
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
          const timer = setTimeout(() => resolve(jsonRes([plane()])), 500)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      expect(calls[0].url).toContain('api.adsb.lol')
      expect(calls[1].url).toContain('api.adsb.lol')
      expect(calls[2].url).toContain('opendata.adsb.fi')
      expect(calls[1].init.signal).not.toBe(calls[2].init.signal)
      await vi.advanceTimersByTimeAsync(500)
      const { res } = await p
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      const body = await res.json()
      expect(body.ac).toHaveLength(1)
      expect(body.source).toBe('adsb.lol')
      expect(cache.store.size).toBe(1) // 成功才写缓存
    } finally {
      vi.useRealTimers()
    }
  })

  it('主源首次超时、重试超时、备源第二窗口后段成功 → 200 X-Source=adsb.fi,总耗时约两个窗口', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_800_000_000_000)
      const start = Date.now()
      const cache = makeCache()
      const calls = []
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('api.adsb.lol')) {
          // 主源重试:模拟自身超时(在第二窗口内快速失败)
          return new Promise((_, reject) => {
            const signal = init?.signal
            const timer = setTimeout(() => {
              const err = new Error('The operation was aborted due to timeout')
              err.name = 'TimeoutError'
              reject(err)
            }, 50)
            signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(signal.reason ?? new Error('aborted'))
            }, { once: true })
          })
        }
        // 备源:第二窗口后段成功(8990ms < 单源 9000ms 预算)
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          const timer = setTimeout(() => resolve(jsonRes([plane('bbb222'), plane('ccc333')])), 8990)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      // 主源重试已超时,但备源仍在进行:必须继续等待而不是立即 502
      await vi.advanceTimersByTimeAsync(100)
      expect(calls).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(8900)
      const { res } = await p
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.source).toBe('adsb.fi')
      expect(body.ac).toHaveLength(2)
      const elapsed = Date.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(17000)
      expect(elapsed).toBeLessThanOrEqual(18000)
      expect(calls.map((c) => (c.url.includes('api.adsb.lol') ? 'lol' : 'fi'))).toEqual(['lol', 'lol', 'fi'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('主源首次超时、重试超时、备源 403 → 502,不写缓存,错误包含两源原因', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_800_000_000_000)
      const start = Date.now()
      const cache = makeCache()
      const calls = []
      globalThis.fetch = (input, init) => {
        const url = String(input)
        calls.push({ url, init })
        if (url.includes('adsb.fi')) return Promise.resolve(new Response('forbidden', { status: 403 }))
        return pendingUntilAbort(init)
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      let done = false
      p.then(() => { done = true })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      // 备源 403 快速返回后,主源重试仍应继续等到自己的 9s 预算耗尽
      await vi.advanceTimersByTimeAsync(8999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const { res } = await p
      expect(res.status).toBe(502)
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      const body = await res.json()
      expect(body.error).toContain('adsb.lol')
      expect(body.error).toContain('adsb.fi')
      expect(body.error).toContain('timeout')
      expect(body.error).toContain('403')
      expect(body.error.indexOf('adsb.lol')).toBeLessThan(body.error.indexOf('adsb.fi'))
      expect(cache.store.size).toBe(0)
      const elapsed = Date.now() - start
      expect(elapsed).toBeGreaterThanOrEqual(18000)
      expect(elapsed).toBeLessThanOrEqual(18000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('主源 HTTP 403/429 不重试主源,备源仍尝试', async () => {
    for (const status of [403, 429]) {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return jsonRes([plane()])
        return new Response('blocked', { status })
      })
      const { res } = await callWorker(`/flights?lat=31&lon=121&dist=250&status=${status}`, { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      expect(calls).toHaveLength(2)
      expect(calls[0].url).toContain('api.adsb.lol')
      expect(calls[1].url).toContain('opendata.adsb.fi')
    }
  })

  it('主源 5xx / 网络错误会重试主源(第二窗口并行),主源重试成功返回 adsb.lol', async () => {
    for (const failure of ['503', 'network']) {
      const cache = makeCache()
      let primaryCalls = 0
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return new Response('forbidden', { status: 403 })
        primaryCalls++
        if (primaryCalls === 1) {
          if (failure === 'network') throw new TypeError('fetch failed')
          return new Response('upstream error', { status: 503 })
        }
        return jsonRes([plane()])
      })
      const { res } = await callWorker(`/flights?lat=31&lon=121&dist=250&failure=${failure}`, { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      expect(primaryCalls).toBe(2)
      expect(calls).toHaveLength(3)
      expect(calls.map((c) => (c.url.includes('api.adsb.lol') ? 'lol' : 'fi'))).toEqual(['lol', 'lol', 'fi'])
    }
  })

  it('主源 200 非法 JSON / 缺少数组不算成功空结果:不重试主源,备源可补位,双源失败 502', async () => {
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return jsonRes([plane()])
        return new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } })
      })
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      expect(calls).toHaveLength(2)
      expect(calls[0].url).toContain('api.adsb.lol')
      expect(calls[1].url).toContain('opendata.adsb.fi')
    }
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return new Response('forbidden', { status: 403 })
        return new Response(JSON.stringify({ error: 'maintenance' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })
      const { res } = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
      expect(res.status).toBe(502)
      const body = await res.json()
      expect(body.error).toContain('adsb.lol')
      expect(body.error).toContain('adsb.fi')
      expect(cache.store.size).toBe(0)
      expect(calls).toHaveLength(2)
    }
  })

  it('主源成功非空只请求一次', async () => {
    const cache = makeCache()
    const calls = stubFetch(async () => jsonRes([plane()]))
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('api.adsb.lol')
  })

  it('主源空 + 备源有数据仍用备源;主源空 + 备源失败保持 200 空结果', async () => {
    // 主源空 + 备源有数据
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return jsonRes([plane('fff999')])
        return jsonRes([])
      })
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.source).toBe('adsb.fi')
      expect(body.ac).toHaveLength(1)
      expect(calls).toHaveLength(2)
    }
    // 主源空 + 备源失败:保留主源空结果 200,不返回 502
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return new Response('forbidden', { status: 403 })
        return jsonRes([])
      })
      const { res } = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('none')
      const body = await res.json()
      expect(body.ac).toEqual([])
      expect(body.source).toBe('none')
      expect(calls).toHaveLength(2)
      const cached = cache.store.values().next().value
      expect(cached?.headers.get('Cache-Control')).toBe('public, max-age=30')
    }
  })

  it('Worker 过滤非法飞机元素:混合数据只保留有效项,缓存/recordTrails/前端 normalize 均安全', async () => {
    const cache = makeCache()
    const valid = plane('abc123')
    const raw = [
      null,
      {},
      { hex: 'badlat', lat: 91, lon: 121 },
      { hex: 'badlon', lat: 31, lon: 181 },
      { hex: '', lat: 31, lon: 121 },
      { hex: 'nonnum', lat: '31', lon: 121 },
      { hex: 'badflight', lat: 31, lon: 121, flight: 123 },
      { hex: 'badarr', lat: 31, lon: 121, t: [] },
      valid,
    ]
    let hubBody = null
    const env = {
      TRAIL_HUB: {
        idFromName: () => 'id',
        get: () => ({
          fetch: async (_url, init) => {
            hubBody = JSON.parse(init.body)
            return Response.json({ ok: true })
          },
        }),
      },
    }
    const calls = stubFetch(async () => jsonRes(raw))
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    expect(calls).toHaveLength(1)
    const body = await res.json()
    expect(body.source).toBe('adsb.lol')
    expect(body.ac).toEqual([valid])
    expect(body.ac.every((a) => a && typeof a === 'object' && typeof a.hex === 'string')).toBe(true)
    const cached = cache.store.values().next().value
    expect((await cached.clone().json()).ac).toEqual([valid])
    expect(hubBody.planes).toHaveLength(1)
    expect(hubBody.planes[0][0]).toBe('abc123')
    // Worker 返回体交给前端 normalize 不再抛错
    expect(() => normalize(body, body.now)).not.toThrow()
    const normalized = normalize(body, body.now)
    expect(normalized).toHaveLength(1)
    expect(normalized[0].hex).toBe('abc123')
  })

  it('主源全部元素无效按空结果继续备源;备源也全无效则返回 200 空结果', async () => {
    // 主源 {ac:[null]} 全无效 → 尝试备源并采用有效备源
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return jsonRes([plane('bbb222')])
        return jsonRes([null])
      })
      const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.source).toBe('adsb.fi')
      expect(body.ac).toEqual([plane('bbb222')])
      expect(calls).toHaveLength(2)
      expect(calls[0].url).toContain('api.adsb.lol')
      expect(calls[1].url).toContain('opendata.adsb.fi')
    }
    // 主源 {ac:[{}]}、备源 {ac:[null]} 都全无效 → 保持 200 空结果(短缓存 30s)
    {
      const cache = makeCache()
      const calls = stubFetch(async (url) => {
        if (url.includes('adsb.fi')) return jsonRes([null])
        return jsonRes([{}])
      })
      const { res } = await callWorker('/flights?lat=32&lon=122&dist=250', { cache, env: {} })
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('none')
      const body = await res.json()
      expect(body).toEqual({ ac: [], source: 'none', now: expect.any(Number) })
      expect(calls).toHaveLength(2)
      const cached = cache.store.values().next().value
      expect(cached?.headers.get('Cache-Control')).toBe('public, max-age=30')
      expect((await cached.clone().json()).ac).toEqual([])
    }
  })

  it('字段级校验:异常字段元素被过滤,合法边界保留;MISS/HIT 缓存均无非法 squawk', async () => {
    const cache = makeCache()
    const validBoundary = {
      hex: 'abc123', flight: '', r: '', t: '', lat: 90, lon: -180,
      alt_baro: 'ground', gs: null, dst: null, baro_rate: null,
      track: null, true_heading: null, calc_track: null, seen_pos: null,
      squawk: '  ', emergency: 'general',
    }
    const validNumeric = {
      hex: 'def456', flight: 'MU123', lat: -90, lon: 180,
      alt_baro: 0, gs: 450, dst: 5.5, baro_rate: -1000, track: 90,
      true_heading: 90, calc_track: 90, seen_pos: 0,
      squawk: 1200, emergency: null,
    }
    const validOctal = {
      hex: 'aaa111', lat: 0, lon: 0, squawk: '7700', emergency: '',
    }
    const base = { hex: 'bad000', lat: 31, lon: 121 }
    const badElements = [
      { ...base, hex: 'bad001', squawk: { toString: null } },
      { ...base, hex: 'bad002', squawk: ['1200'] },
      { ...base, hex: 'bad003', squawk: true },
      { ...base, hex: 'bad004', squawk: '1238' }, // 8 不是八进制数字
      { ...base, hex: 'bad005', squawk: '12345' }, // 超过 4 位
      { ...base, hex: 'bad021', squawk: 1289 }, // 数字含 8/9,不是合法八进制 squawk
      { ...base, hex: 'bad022', squawk: `${' '.repeat(20)}1200` }, // 原始长度异常
      { ...base, hex: 'bad006', gs: '450' },
      { ...base, hex: 'bad007', gs: {} },
      { ...base, hex: 'bad008', dst: '5' },
      { ...base, hex: 'bad009', baro_rate: null, seen_pos: '5' },
      { ...base, hex: 'bad010', track: '90' },
      { ...base, hex: 'bad011', true_heading: [] },
      { ...base, hex: 'bad012', calc_track: true },
      { ...base, hex: 'bad013', alt_baro: '30000' },
      { ...base, hex: 'bad014', alt_baro: {} },
      { ...base, hex: 'bad015', emergency: {} },
      { ...base, hex: 'bad016', emergency: 123 },
      { ...base, hex: 'bad017', emergency: 'x'.repeat(41) },
      { ...base, hex: 'bad018', flight: 123 },
      { ...base, hex: 'bad019', lat: '31' },
      { ...base, hex: 'bad020', lon: Infinity },
      // 1e999 经 JSON.parse 后成为 Infinity,验证有限数值约束
      { ...base, hex: 'badinf', gs: '__INF__' },
    ]
    const rawBody = JSON.stringify({ ac: [validBoundary, ...badElements, validNumeric, validOctal] })
      .replace('"__INF__"', '1e999')
    const calls = stubFetch(async () => new Response(rawBody, {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const expected = [validBoundary, validNumeric, validOctal]
    const first = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(first.res.status).toBe(200)
    expect(first.res.headers.get('X-Source')).toBe('adsb.lol')
    expect(calls).toHaveLength(1)
    const body = await first.res.json()
    expect(body.ac).toEqual(expected)
    expect(JSON.stringify(body)).not.toContain('toString')
    for (const a of body.ac) {
      expect(a.hex).toBeTruthy()
      expect(a.lat).toBeGreaterThanOrEqual(-90)
      expect(a.lat).toBeLessThanOrEqual(90)
    }
    // MISS 写入的缓存副本同样只含合法元素(无非法 squawk)
    const cached = cache.store.values().next().value
    const cachedBody = await cached.clone().json()
    expect(cachedBody.ac).toEqual(expected)
    expect(JSON.stringify(cachedBody)).not.toContain('toString')

    // 第二次命中缓存:不再回源,HIT 响应仍无非法元素
    const calls2 = stubFetch(async () => { throw new Error('HIT must not refetch') })
    const second = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(second.res.status).toBe(200)
    expect(second.res.headers.get('X-Cache')).toBe('HIT')
    expect(calls2).toHaveLength(0)
    const hitBody = await second.res.json()
    expect(hitBody.ac).toEqual(expected)
    expect(JSON.stringify(hitBody)).not.toContain('toString')
    expect(() => normalize(hitBody, hitBody.now)).not.toThrow()
    expect(normalize(hitBody, hitBody.now)).toHaveLength(3)
  })

  it('HIT 已缓存非法元素时防御性过滤响应且不重写延长旧缓存 TTL,前端不再抛错', async () => {
    const cache = makeCache()
    const key = `https://cache.geopulse.internal/v3?u=${encodeURIComponent('https://api.adsb.lol/v2/point/31/121/250')}`
    const t0 = 1_800_000_000_000
    const valid = plane('abc123')
    const legacyBody = {
      ac: [
        null,
        { ...plane('bad001'), squawk: { toString: null } },
        { ...plane('bad002'), gs: '450' },
        valid,
      ],
      source: 'adsb.lol',
      now: t0,
    }
    cache.store.set(key, new Response(JSON.stringify(legacyBody), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=180',
        'X-Source': 'adsb.lol',
        'X-Stored-At': String(t0),
      },
    }))
    const cachedBefore = cache.store.get(key)
    const calls = stubFetch(async () => { throw new Error('HIT must not refetch') })
    const { res } = await callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
    expect(calls).toHaveLength(0)
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('HIT')
    expect(res.headers.get('X-Source')).toBe('adsb.lol')
    const body = await res.json()
    expect(body.ac).toEqual([valid])
    expect(body.source).toBe('adsb.lol')
    expect(JSON.stringify(body)).not.toContain('toString')
    expect(() => normalize(body, body.now)).not.toThrow()
    expect(normalize(body, body.now)).toHaveLength(1)
    // 仅过滤本次响应,不重新 put 缓存以免延长旧副本寿命
    expect(cache.store.get(key)).toBe(cachedBefore)
  })

  it('第二窗口主源重试全无效时等待备源结果,不被无效重试抢占', async () => {
    vi.useFakeTimers()
    try {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('api.adsb.lol')) return Promise.resolve(jsonRes([null, {}]))
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          setTimeout(() => resolve(jsonRes([plane('bbb222')])), 300)
        })
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(300)
      const { res } = await p
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.source).toBe('adsb.fi')
      expect(body.ac).toEqual([plane('bbb222')])
      expect(calls[2].init.signal.aborted).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('第二窗口主源重试快速返回空数组时不抢走仍在进行的备源成功', async () => {
    vi.useFakeTimers()
    try {
      const cache = makeCache()
      const calls = []
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('api.adsb.lol')) return Promise.resolve(jsonRes([]))
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          setTimeout(() => resolve(jsonRes([plane('ddd444')])), 500)
        })
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(500)
      const { res } = await p
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      const body = await res.json()
      expect(body.ac).toHaveLength(1)
      expect(calls[2].init.signal.aborted).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('第二窗口备源抢先成功时 abort 仍在进行的主源重试并清理 timer', async () => {
    vi.useFakeTimers()
    try {
      const cache = makeCache()
      const calls = []
      let primaryRetryAbortCount = 0
      let backupAborted = false
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        const signal = init?.signal
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('api.adsb.lol')) {
          signal?.addEventListener('abort', () => { primaryRetryAbortCount++ }, { once: true })
          return pendingUntilAbort(init)
        }
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            backupAborted = true
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
          setTimeout(() => resolve(jsonRes([plane()])), 100)
        })
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      expect(calls).toHaveLength(3)
      const primaryRetrySignal = calls[1].init.signal
      const backupSignal = calls[2].init.signal
      expect(primaryRetrySignal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
      const { res } = await p
      await vi.advanceTimersByTimeAsync(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.fi')
      expect(primaryRetrySignal.aborted).toBe(true)
      expect(primaryRetryAbortCount).toBe(1)
      expect(backupSignal.aborted).toBe(false)
      expect(backupAborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('第二窗口主源重试先成功时 abort 仍在进行的备源并清理 timer', async () => {
    vi.useFakeTimers()
    try {
      const cache = makeCache()
      const calls = []
      let backupAbortCount = 0
      globalThis.fetch = (input, init) => {
        const url = String(input)
        const idx = calls.length
        calls.push({ url, init })
        const signal = init?.signal
        if (idx === 0) return pendingUntilAbort(init)
        if (url.includes('api.adsb.lol')) {
          return new Promise((resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
            setTimeout(() => resolve(jsonRes([plane()])), 50)
          })
        }
        signal?.addEventListener('abort', () => { backupAbortCount++ }, { once: true })
        return pendingUntilAbort(init)
      }
      const p = callWorker('/flights?lat=31&lon=121&dist=250', { cache, env: {} })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9000)
      await vi.advanceTimersByTimeAsync(50)
      const { res } = await p
      await vi.advanceTimersByTimeAsync(0)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Source')).toBe('adsb.lol')
      expect(calls).toHaveLength(3)
      expect(calls[2].init.signal.aborted).toBe(true)
      expect(backupAbortCount).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

/* ═══════════════════════════════════════════════════════════════
 * AIS 上游握手 open 超时
 * ═══════════════════════════════════════════════════════════════ */
describe('AIS 上游 WebSocket open 超时', () => {
  it('常量基线:AIS_OPEN_TIMEOUT_MS = 10000', () => {
    expect(AIS_OPEN_TIMEOUT_MS).toBe(10000)
  })

  it('open 永不触发时 10s 超时断开:lastError.category=timeout,retry/retryAt 递增并 setAlarm', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_800_000_000_000)
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      await hub.connectUpstream()
      const ws1 = FakeWebSocket.instances.at(-1)
      expect(hub.upstream).toBe(ws1)
      expect(hub.connecting).toBe(true)
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      await vi.advanceTimersByTimeAsync(AIS_OPEN_TIMEOUT_MS - 1)
      expect(hub.upstream).toBe(ws1)
      expect(hub.connecting).toBe(true)
      expect(ws1.readyState).toBe(0)
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBeNull()
      expect(hub.connecting).toBe(false)
      expect(hub.subscribed).toBe(false)
      expect(ws1.readyState).toBe(3)
      expect(ws1.closeArgs).toEqual([1011, 'open timeout'])
      expect(hub.lastError.category).toBe('timeout')
      expect(Number.isFinite(hub.lastError.at)).toBe(true)
      expect(hub.errorFrames).toBe(0) // 握手超时不是错误帧
      expect(hub.retry).toBe(1)
      expect(hub.retryAt).toBeGreaterThan(Date.now())
      expect(state.alarms.at(-1)).toBe(hub.retryAt)
      expect(vi.getTimerCount()).toBe(0)
      const stored = await state.storage.get('ais:lastError')
      expect(stored).toEqual({ category: 'timeout', at: hub.lastError.at })
      expect(JSON.stringify([...state.map.entries()])).not.toContain(SECRET)
      expect(allLoggedText()).not.toContain(SECRET)

      // alarm 到点重连;第二次仍不 open 时退避继续递增
      const firstRetryAt = hub.retryAt
      await hub.alarm()
      const ws2 = FakeWebSocket.instances.at(-1)
      expect(ws2).not.toBe(ws1)
      expect(hub.upstream).toBe(ws2)
      await vi.advanceTimersByTimeAsync(AIS_OPEN_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBeNull()
      expect(ws2.readyState).toBe(3)
      expect(hub.retry).toBe(2)
      expect(hub.retryAt).toBeGreaterThan(firstRetryAt)
      expect(state.alarms.at(-1)).toBe(hub.retryAt)
    } finally {
      vi.useRealTimers()
    }
  })

  it('open 成功清理 timer:后续 fake timer 推进不误断开连接', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      await hub.connectUpstream()
      const ws1 = FakeWebSocket.instances.at(-1)
      await ws1.open()
      expect(hub.subscribed).toBe(true)
      expect(hub.upstream).toBe(ws1)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(AIS_OPEN_TIMEOUT_MS * 3)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBe(ws1)
      expect(ws1.readyState).toBe(1)
      expect(ws1.closeArgs).toBeNull()
      expect(hub.retry).toBe(0)
      expect(hub.lastError).toBeNull()
      expect(state.alarms).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('close 后清理 timer:重连的新连接不受旧 timer/迟到事件影响', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      await hub.connectUpstream()
      const ws1 = FakeWebSocket.instances.at(-1)
      ws1.close() // 未 open 即关闭:FakeWebSocket 同步触发 close 监听
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBeNull()
      expect(hub.retry).toBe(1)
      expect(state.alarms).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)

      await hub.alarm()
      const ws2 = FakeWebSocket.instances.at(-1)
      expect(ws2).not.toBe(ws1)
      // 旧连接迟到的 open/error 不得清理新连接 timer 或影响新连接状态
      for (const fn of ws1.listeners.open) fn({})
      for (const fn of ws1.listeners.error) fn({})
      expect(hub.upstream).toBe(ws2)
      expect(hub.retry).toBe(1)
      expect(vi.getTimerCount()).toBeGreaterThan(0) // 新连接握手 timer 仍有效
      await ws2.open()
      expect(hub.upstream).toBe(ws2)
      const retryBefore = hub.retry
      await vi.advanceTimersByTimeAsync(AIS_OPEN_TIMEOUT_MS * 3)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBe(ws2)
      expect(ws2.readyState).toBe(1)
      expect(ws2.closeArgs).toBeNull()
      expect(hub.retry).toBe(retryBefore)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('error 在 open 前触发时清理 timer 并只排程一次重连', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      await hub.connectUpstream()
      const ws1 = FakeWebSocket.instances.at(-1)
      ws1.error()
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBeNull()
      expect(ws1.readyState).toBe(3)
      expect(hub.retry).toBe(1)
      expect(state.alarms).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('最后客户端 send 抛错时关闭上游并清理 openTimer,不排程重连', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const bad = makeClient()
      bad.send = () => { throw new Error('client gone') }
      hub.clients.add(bad)
      hub.clientBox.set(bad, null)
      await hub.connectUpstream()
      const ws = FakeWebSocket.instances.at(-1)
      await ws.open()
      expect(hub.subscribed).toBe(true)
      expect(ws.readyState).toBe(1)
      const frame = JSON.stringify({
        MessageType: 'PositionReport',
        Message: { PositionReport: { UserID: 412345678, Latitude: 31, Longitude: 121 } },
      })
      await ws.message(frame)
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
      expect(hub.upstream).toBeNull()
      expect(ws.readyState).toBe(3)
      expect(hub.connecting).toBe(false)
      expect(hub.subscribed).toBe(false)
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('仍有健康客户端时 send 抛错只摘除坏客户端,上游保持打开并继续扇出', async () => {
    globalThis.WebSocket = FakeWebSocket
    const state = makeDOState()
    const hub = new AISHub(state, { AIS_API_KEY: SECRET })
    await state.blocked
    const bad = makeClient()
    bad.send = () => { throw new Error('client gone') }
    const good = makeClient()
    hub.clients.add(bad)
    hub.clients.add(good)
    hub.clientBox.set(bad, null)
    hub.clientBox.set(good, null)
    await hub.connectUpstream()
    const ws = FakeWebSocket.instances.at(-1)
    await ws.open()
    const frame = JSON.stringify({
      MessageType: 'PositionReport',
      Message: { PositionReport: { UserID: 412345678, Latitude: 31, Longitude: 121 } },
    })
    await ws.message(frame)
    expect(hub.clients.has(bad)).toBe(false)
    expect(hub.clientBox.has(bad)).toBe(false)
    expect(hub.clients.has(good)).toBe(true)
    expect(hub.clientBox.has(good)).toBe(true)
    expect(good.sent).toEqual([frame])
    expect(hub.upstream).toBe(ws)
    expect(ws.readyState).toBe(1)
    expect(ws.closeArgs).toBeNull()
    expect(hub.retry).toBe(0)
    expect(state.alarms).toHaveLength(0)
  })

  it('握手期间最后客户端离开:清理 timer、摘除并关闭上游,不排程重连', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      await hub.connectUpstream()
      const ws = FakeWebSocket.instances.at(-1)
      expect(hub.upstream).toBe(ws)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      hub.dropClient(client)
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
      expect(hub.upstream).toBeNull()
      expect(ws.readyState).toBe(3)
      expect(hub.connecting).toBe(false)
      expect(hub.subscribed).toBe(false)
      expect(hub.retry).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('无 Key 分支清理已有 upstream/openTimer/clientBox 与 pending alarm,不遗留连接', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, [0, 0, 10, 10])
      await hub.connectUpstream()
      const ws1 = FakeWebSocket.instances.at(-1)
      expect(hub.upstream).toBe(ws1)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      hub.scheduleReconnect()
      expect(state.alarms.length).toBeGreaterThan(0)

      hub.env = {} // Key 缺失
      await hub.connectUpstream()
      await vi.advanceTimersByTimeAsync(0)
      expect(client.closed).toEqual([[1011, 'server misconfigured']])
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
      expect(hub.upstream).toBeNull()
      expect(ws1.readyState).toBe(3)
      expect(hub.connecting).toBe(false)
      expect(hub.subscribed).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(FakeWebSocket.instances).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('最后客户端离开取消 pending alarm;仍有其他客户端时保留重连 alarm', async () => {
    vi.useFakeTimers()
    try {
      globalThis.WebSocket = FakeWebSocket
      const state = makeDOState()
      const hub = new AISHub(state, { AIS_API_KEY: SECRET })
      await state.blocked
      const c1 = makeClient()
      const c2 = makeClient()
      hub.clients.add(c1)
      hub.clients.add(c2)
      hub.clientBox.set(c1, null)
      hub.clientBox.set(c2, null)
      await hub.connectUpstream()
      const ws = FakeWebSocket.instances.at(-1)
      await ws.open()
      ws.error() // teardown 排程退避 alarm
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.upstream).toBeNull()
      expect(hub.retry).toBe(1)
      expect(state.alarms).toHaveLength(1)
      const pendingRetryAt = hub.retryAt

      // 还有客户端时:drop 一个客户端不得取消重连 alarm
      hub.dropClient(c1)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.clients.size).toBe(1)
      expect(state.alarms).toHaveLength(1)
      expect(state.alarms[0]).toBe(pendingRetryAt)

      // 最后客户端离开:取消无意义 alarm,且不排程新 alarm/timer
      hub.dropClient(c2)
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
      expect(state.alarms).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(hub.upstream).toBeNull()

      // 新客户端重新加入:保留原退避截止时间,不绕过退避,只恢复原 retryAt 的 alarm
      const c3 = makeClient()
      hub.clients.add(c3)
      hub.clientBox.set(c3, null)
      const instancesBefore = FakeWebSocket.instances.length
      await hub.connectUpstream()
      await vi.advanceTimersByTimeAsync(0)
      expect(FakeWebSocket.instances).toHaveLength(instancesBefore)
      expect(state.alarms).toEqual([pendingRetryAt])
      expect(hub.upstream).toBeNull()
      // alarm 到点后恢复正常重连
      await hub.alarm()
      const ws2 = FakeWebSocket.instances.at(-1)
      expect(ws2).not.toBe(ws)
      expect(hub.upstream).toBe(ws2)
      await ws2.open()
      expect(hub.subscribed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('deleteAlarm 缺失/同步抛错/异步拒绝时 dropClient 仍异常安全', async () => {
    const cases = [
      undefined,
      () => { throw new Error('sync deleteAlarm failure') },
      () => Promise.reject(new Error('async deleteAlarm failure')),
    ]
    for (const impl of cases) {
      const state = makeDOState()
      if (impl === undefined) delete state.storage.deleteAlarm
      else state.storage.deleteAlarm = impl
      const hub = new AISHub(state, {})
      await state.blocked
      const client = makeClient()
      hub.clients.add(client)
      hub.clientBox.set(client, null)
      expect(() => hub.dropClient(client)).not.toThrow()
      expect(hub.clients.size).toBe(0)
      expect(hub.clientBox.size).toBe(0)
    }
    await Promise.resolve()
  })
})
