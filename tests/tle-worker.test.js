// Worker /tle /satcat 回归:超时、重试、stale 语义、HTTP 状态码。
// 全部离线:注入 fetch 桩与 caches.default 桩。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as workerModule from '../worker/worker.js'
import { buildCatalog, bulkRecords, DEDUP_BODY, NOW, HOUR } from './helpers/tleFixtures.js'

const worker = workerModule.default
const UPSTREAM = workerModule.UPSTREAM // 修复前不存在 → undefined(命名空间导入避免链接期报错)
const FALLBACK_PLAN = workerModule.TLE_FALLBACK_PLAN
const SNAPSHOT_URL = `${workerModule.DEFAULT_TLE_SNAPSHOT_ORIGIN}/data/active.tle`
const PRIMARY_RE = /celestrak\.org/

// active 组的记录数守卫是 5000 条(防止被截断的响应污染 2h 边缘缓存),夹具必须高于它
const TLE_BODY = buildCatalog(bulkRecords({ count: 6000, baseMs: NOW - HOUR }))
// 体积够 minBytes(10000)但记录数不够 minRecords(5000):模拟"200 但只吐了一半"
const TRUNCATED_BODY = buildCatalog(bulkRecords({ count: 200, baseMs: NOW - HOUR }))
const BIG = TLE_BODY.length > 10000

function makeCache() {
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

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms)
  if (signal) {
    if (signal.aborted) { clearTimeout(t); reject(signal.reason); return }
    signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true })
  }
})

let cache
let calls
let originalFetch
let originalCaches
let shippedFallbackTimeoutMs

beforeEach(() => {
  cache = makeCache()
  calls = []
  originalFetch = globalThis.fetch
  originalCaches = globalThis.caches
  globalThis.caches = { default: cache.api }
  shippedFallbackTimeoutMs = FALLBACK_PLAN?.timeoutMs
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.caches = originalCaches
  if (UPSTREAM?.['/tle']) UPSTREAM['/tle'].timeoutMs = UPSTREAM['/tle'].__shippedTimeoutMs ?? UPSTREAM['/tle'].timeoutMs
  if (FALLBACK_PLAN) FALLBACK_PLAN.timeoutMs = shippedFallbackTimeoutMs
})

function stubFetch(handler) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
}

const okTle = () => new Response(TLE_BODY, {
  status: 200,
  headers: { 'content-type': 'text/plain; charset=utf-8' },
})

const primaryCalls = () => calls.filter((c) => PRIMARY_RE.test(c.url)).length
const snapshotCalls = () => calls.filter((c) => c.url === SNAPSHOT_URL).length

async function call(path, { method = 'GET', env: envOverride = null } = {}) {
  const pending = []
  const ctx = { waitUntil: (p) => pending.push(p) }
  const env = { TRAILS: { get: async () => null, put: async () => {} }, ...(envOverride || {}) }
  const res = await worker.fetch(new Request(`https://geopulse-api.guofeng.me${path}`, { method }), env, ctx)
  await Promise.all(pending)
  return res
}

describe('Worker /tle 上游计划(回归:曾经硬编码 9000ms)', () => {
  it('导出可审计的上游计划,且 /tle 超时显著大于旧的 9s', () => {
    expect(UPSTREAM).toBeTruthy()
    expect(UPSTREAM['/tle']).toBeTruthy()
    expect(UPSTREAM['/tle'].timeoutMs).toBeGreaterThanOrEqual(20000)
    expect(UPSTREAM['/tle'].attempts).toBeGreaterThanOrEqual(2)
    expect(UPSTREAM['/tle'].staleTtl).toBeGreaterThanOrEqual(86400)
    expect(UPSTREAM['/satcat'].timeoutMs).toBeGreaterThanOrEqual(20000)
    // 其他端点保持原有 9s,避免无谓放大等待
    expect(UPSTREAM['/route'].timeoutMs).toBe(9000)
  })
})

describe('Worker /tle 正常路径', () => {
  it('成功时返回 200 + X-Cache: MISS,并同时写入 fresh 与 stale 两份缓存', async () => {
    expect(BIG).toBe(true)
    stubFetch(async () => okTle())
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(res.headers.get('X-Source')).toBe('primary')
    const body = await res.text()
    expect(body.length).toBe(TLE_BODY.length)
    // fresh + stale 两份
    expect(cache.store.size).toBe(2)
    expect([...cache.store.keys()].some((k) => k.includes('stale=1'))).toBe(true)
  })

  it('命中新鲜缓存时不再回源(保持既有 X-Cache: HIT 语义)', async () => {
    stubFetch(async () => { throw new Error('should not fetch') })
    cache.store.set(
      'https://cache.geopulse.internal/v3?u=' + encodeURIComponent('https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle'),
      new Response(TLE_BODY, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=7200' } }),
    )
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('HIT')
    expect(calls).toHaveLength(0)
  })

  it('非法 group 仍然 400', async () => {
    stubFetch(async () => okTle())
    const res = await call('/tle?group=../../etc')
    expect(res.status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('Worker /tle 失败与 stale 语义', () => {
  it('上游超时:有限重试后返回 502 + UPSTREAM_TIMEOUT + no-store', async () => {
    expect(UPSTREAM).toBeTruthy()
    UPSTREAM['/tle'].__shippedTimeoutMs = UPSTREAM['/tle'].timeoutMs
    UPSTREAM['/tle'].timeoutMs = 40 // 仅为让测试快速触发超时机制
    FALLBACK_PLAN.timeoutMs = 40 // 同上:备用源也必须真的超时
    stubFetch(async (url, init) => { await wait(400, init?.signal); return okTle() })
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body.code).toBe('UPSTREAM_TIMEOUT')
    expect(primaryCalls()).toBe(UPSTREAM['/tle'].attempts)
    expect(snapshotCalls()).toBe(FALLBACK_PLAN.attempts)
  })

  it('上游网络错误:重试后 502 + UPSTREAM_NETWORK', async () => {
    stubFetch(async () => { throw new Error('ECONNRESET') })
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('UPSTREAM_NETWORK')
    expect(primaryCalls()).toBe(UPSTREAM['/tle'].attempts)
    expect(snapshotCalls()).toBe(FALLBACK_PLAN.attempts)
  })

  it('上游 5xx:重试后 502 + UPSTREAM_HTTP', async () => {
    stubFetch(async () => new Response('boom', { status: 500 }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('UPSTREAM_HTTP')
    expect(primaryCalls()).toBe(UPSTREAM['/tle'].attempts)
    expect(snapshotCalls()).toBe(FALLBACK_PLAN.attempts)
  })

  it('CelesTrak 去重 403:不重试,503 + UPSTREAM_DEDUP + Retry-After', async () => {
    stubFetch(async () => new Response(DEDUP_BODY, { status: 403, headers: { 'content-type': 'text/plain' } }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('Retry-After')).toBeTruthy()
    expect((await res.json()).code).toBe('UPSTREAM_DEDUP')
    expect(calls).toHaveLength(1)
  })

  it('上游失败但有 stale 副本:200 + X-Cache: STALE + X-Stale + no-store', async () => {
    // 先成功一次,落下 stale 副本
    stubFetch(async () => okTle())
    await call('/tle?group=active')
    const staleKey = [...cache.store.keys()].find((k) => k.includes('stale=1'))
    expect(staleKey).toBeTruthy()
    // 模拟新鲜缓存过期(2h TTL 到期)而 stale 副本(7d TTL)仍在
    cache.store.delete([...cache.store.keys()].find((k) => !k.includes('stale=1')))
    // 再让上游失败
    calls = []
    stubFetch(async () => { throw new Error('ECONNRESET') })
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Stale')).toBe('1')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(Number(res.headers.get('X-Stale-Age'))).toBeGreaterThanOrEqual(0)
    expect((await res.text()).length).toBe(TLE_BODY.length)
  })

  it('响应体读取中断(超时发生在 body 阶段)不得抛出未捕获异常', async () => {
    stubFetch(async () => ({
      status: 200,
      ok: true,
      headers: { get: () => 'text/plain; charset=utf-8' },
      arrayBuffer: async () => { throw new Error('TimeoutError: body aborted') },
    }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.json()).code).toBe('UPSTREAM_BAD_BODY')
  })

  it('上游把 HTML 错误页当 200 返回:502 + UPSTREAM_BAD_BODY,不污染缓存', async () => {
    stubFetch(async () => new Response('<html>maintenance</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('UPSTREAM_BAD_BODY')
    expect(cache.store.size).toBe(0)
  })

  it('响应过小:502 + UPSTREAM_BAD_BODY', async () => {
    stubFetch(async () => new Response('tiny', { status: 200, headers: { 'content-type': 'text/plain' } }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('UPSTREAM_BAD_BODY')
  })

  it('成功时不得返回 stale 副本', async () => {
    stubFetch(async () => okTle())
    await call('/tle?group=active')
    // 只保留 stale 副本,让下一次请求必然回源
    const freshKey = [...cache.store.keys()].find((k) => !k.includes('stale=1'))
    cache.store.delete(freshKey)
    calls = []
    const res = await call('/tle?group=active')
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('X-Stale')).toBeNull()
    expect(calls).toHaveLength(1)
  })
})

describe('Worker /tle 多源回退(CelesTrak 对 CF 出口 IP 长期 522 时的可用路径)', () => {
  it('主源失败 → 站点构建快照兜底:200 + X-Cache: STALE + X-Stale + no-store,并写入 stale 副本', async () => {
    stubFetch(async (url) => (url === SNAPSHOT_URL ? okTle() : new Response('boom', { status: 522 })))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Stale')).toBe('1')
    expect(res.headers.get('X-Source')).toBe('fallback')
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_HTTP')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.text()).length).toBe(TLE_BODY.length)
    expect(primaryCalls()).toBe(UPSTREAM['/tle'].attempts)
    expect(snapshotCalls()).toBe(1)
    // 只写 stale 副本:兜底快照绝不能进 2h 新鲜缓存冒充实时回源
    const keys = [...cache.store.keys()]
    expect(keys.some((k) => k.includes('stale=1'))).toBe(true)
    expect(keys.some((k) => !k.includes('stale=1'))).toBe(false)
  })

  it('兜底快照也失败时,仍走边缘 stale 副本(「有兜底却永远没副本」的空壳状态不再出现)', async () => {
    stubFetch(async (url) => (url === SNAPSHOT_URL ? okTle() : new Response('boom', { status: 522 })))
    await call('/tle?group=active')
    expect([...cache.store.keys()].some((k) => k.includes('stale=1'))).toBe(true)

    calls = []
    stubFetch(async () => { throw new Error('ECONNRESET') })
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Cache')).toBe('STALE')
    expect(res.headers.get('X-Stale')).toBe('1')
  })

  it('主源与快照都失败且没有任何副本:仍然 502 + 原因码,绝不返回假数据', async () => {
    stubFetch(async () => new Response('boom', { status: 522 }))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.json()).code).toBe('UPSTREAM_HTTP')
    expect(cache.store.size).toBe(0)
  })

  it('记录数守卫:主源 200 但被截断 → 拒绝并落到备用源,不污染新鲜缓存', async () => {
    stubFetch(async (url) => (url === SNAPSHOT_URL
      ? okTle()
      : new Response(TRUNCATED_BODY, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })))
    const res = await call('/tle?group=active')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
    expect(res.headers.get('X-Upstream-Error')).toBe('UPSTREAM_BAD_BODY')
    expect([...cache.store.keys()].some((k) => !k.includes('stale=1'))).toBe(false)
  })

  it('主源成功时不打备用源', async () => {
    stubFetch(async () => okTle())
    const res = await call('/tle?group=active')
    expect(res.headers.get('X-Cache')).toBe('MISS')
    expect(res.headers.get('X-Upstream-Name')).toBe('celestrak')
    expect(snapshotCalls()).toBe(0)
  })

  it('非 active 分组不挂快照兜底(只有主源 + 边缘 stale 副本)', async () => {
    stubFetch(async () => new Response('boom', { status: 522 }))
    const res = await call('/tle?group=stations')
    expect(res.status).toBe(502)
    expect(snapshotCalls()).toBe(0)
  })

  it('TLE_SNAPSHOT_ORIGIN 可覆盖兜底源(自建部署)', async () => {
    stubFetch(async (url) => (url === 'https://example.test/data/active.tle'
      ? okTle()
      : new Response('boom', { status: 522 })))
    const res = await call('/tle?group=active', { env: { TLE_SNAPSHOT_ORIGIN: 'https://example.test/' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Upstream-Name')).toBe('snapshot')
  })

  it('countTleRecords 只数"第 1 行 + 紧随第 2 行"的成对记录', () => {
    expect(workerModule.countTleRecords(TLE_BODY)).toBe(6000)
    expect(workerModule.countTleRecords(TRUNCATED_BODY)).toBe(200)
    expect(workerModule.countTleRecords('1 25544U 98067A   26297.12345678\n')).toBe(0)
    expect(workerModule.countTleRecords('')).toBe(0)
  })
})

describe('Worker 既有行为回归(重写 cachedProxy 后不得退化)', () => {
  it('/typhoon/list 主源失败时回退上一年文件(X-Source: fallback)', async () => {
    const year = new Date().getUTCFullYear()
    stubFetch(async (url) => {
      if (url.includes(`/${year}.json`)) return new Response('boom', { status: 500 })
      // /typhoon/list 有 minBytes: 100,响应必须足够大
      const list = Array.from({ length: 20 }, (_, i) => ({
        tfbh: `2025${String(i).padStart(2, '0')}`,
        name: `台风示例-${i}`,
        track: [[1, 2, 3], [4, 5, 6]],
      }))
      return new Response(JSON.stringify(list), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const res = await call('/typhoon/list')
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Source')).toBe('fallback')
    expect(calls).toHaveLength(2)
  })

  it('无 fallback 的端点失败仍返回 502 + no-store', async () => {
    stubFetch(async () => new Response('boom', { status: 500 }))
    const res = await call('/route?callsign=CCA123')
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await res.json()).code).toBe('UPSTREAM_HTTP')
  })

  it('OPTIONS 预检与根路径不变', async () => {
    const preflight = await call('/tle', { method: 'OPTIONS' })
    expect(preflight.status).toBe(200)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*')
    const root = await call('/')
    expect(root.status).toBe(200)
    const body = await root.json()
    expect(body.endpoints).toContain('/tle')
  })
})
