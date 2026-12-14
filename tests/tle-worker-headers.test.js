// Worker 响应头契约落地:X-Cache / X-Stale / X-Stale-Age / X-Upstream-Error
// 必须被前端读取并映射为稳定原因码;stale 副本绝不允许在 UI 语义上冒充实时。
import { describe, it, expect } from 'vitest'
import { TLE_POLICY } from '../src/hooks/tleStats.js'
import { createTleLoader } from '../src/hooks/tleLoader.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { describeTleReasons, tleStatusCopy } from '../src/utils/interaction.js'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

const LOCAL_STALE = buildCatalog(bulkRecords({ count: 40, baseMs: NOW - 3 * DAY, spreadMs: HOUR }))
const WORKER_FRESH = buildCatalog(bulkRecords({ count: 40, baseMs: NOW - 30 * 60e3, spreadMs: HOUR }))

const headersOf = (obj) => ({ get: (k) => obj[String(k).toLowerCase()] ?? null })

const makeLoader = (workerImpl) => {
  const calls = []
  const loader = createTleLoader({
    fetchText: async (url, opts = {}) => {
      calls.push({ url, opts })
      if (url === '/data/active.tle') return { text: LOCAL_STALE, status: 200, headers: headersOf({}) }
      if (url === '/data/tle-meta.json') throw new Error('404')
      return workerImpl(url, opts)
    },
    parse: (t, o) => parseTLE(t, o),
    now: () => NOW,
    policy: TLE_POLICY,
    minRecords: 10,
    urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
  })
  return { loader, calls }
}

describe('Worker 响应头 → 稳定原因码', () => {
  it('stale 副本:必须如实标记来源备注,但数据是否实时只看星历年龄', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH, // 纪元新鲜,但这是上游失败后兜底的 stale 副本
      status: 200,
      headers: headersOf({
        'x-cache': 'STALE',
        'x-stale': '1',
        'x-stale-age': '123',
        'x-upstream-error': 'UPSTREAM_TIMEOUT',
      }),
    }))
    const r = await loader.load()
    expect(r.ok).toBe(true)
    expect(r.source).toBe('worker')
    expect(r.degradedReasons).toContain('worker-stale-copy')
    expect(r.sourceNotes).toContain('worker-stale-copy')
    expect(r.sourceNotes).toContain('worker-upstream-timeout')
    expect(r.workerStaleAgeMs).toBe(123000)
    expect(r.workerCache).toBe('STALE')
    // 数据本身在 24 小时实时口径内 → 不降级;来源备注如实说明"这是旧副本,不是新鲜回源"
    expect(r.status).toBe('fresh')
    expect(r.degraded).toBe(false)
  })

  it('备用上游(站点构建快照)必须如实标注来源,不得顶着主源的名字', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH,
      status: 200,
      headers: headersOf({ 'x-cache': 'STALE', 'x-stale': '1', 'x-upstream-name': 'snapshot' }),
    }))
    const r = await loader.load()
    expect(r.sourceNotes).toContain('worker-source-snapshot')
    expect(r.degraded).toBe(false)
  })

  it('边缘缓存命中:只记 note,不降级', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH,
      status: 200,
      headers: headersOf({ 'x-cache': 'HIT' }),
    }))
    const r = await loader.load()
    expect(r.sourceNotes).toContain('worker-cache-hit')
    expect(r.degradedReasons).not.toContain('worker-stale-copy')
    expect(r.degraded).toBe(false)
    expect(r.workerCache).toBe('HIT')
    expect(r.workerStaleAgeMs).toBeNull()
  })

  it('正常回源(MISS):不产生 stale/缓存相关原因码', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH,
      status: 200,
      headers: headersOf({ 'x-cache': 'MISS', 'x-source': 'primary' }),
    }))
    const r = await loader.load()
    expect(r.workerCache).toBe('MISS')
    expect(r.sourceNotes).not.toContain('worker-stale-copy')
    expect(r.degraded).toBe(false)
  })

  it('Worker 返回 503 UPSTREAM_DEDUP:映射为 worker-upstream-dedup,不视为降级(上游只是无新数据)', async () => {
    const { loader } = makeLoader(async () => {
      throw Object.assign(new Error('503'), { status: 503, code: 'UPSTREAM_DEDUP' })
    })
    const r = await loader.load()
    expect(r.source).toBe('local')
    expect(r.sourceNotes).toContain('worker-upstream-dedup')
    expect(r.degradedReasons).not.toContain('worker-upstream-dedup')
  })

  it('Worker 返回 502 UPSTREAM_TIMEOUT:映射为 worker-upstream-timeout 并只记来源备注（degraded 仍由数据年龄决定）', async () => {
    const { loader } = makeLoader(async () => {
      throw Object.assign(new Error('502'), { status: 502, code: 'UPSTREAM_TIMEOUT' })
    })
    const r = await loader.load()
    expect(r.source).toBe('local')
    expect(r.sourceNotes).toContain('worker-upstream-timeout')
    // 来源失败不构成数据可信度降级:本地快照是否"非实时"由数据年龄决定
    expect(r.degraded).toBe(false)
  })

  it('Worker 失败但响应没有 code:保持既有 worker-failed 原因码(向后兼容)', async () => {
    const { loader } = makeLoader(async () => { throw new Error('502 TimeoutError') })
    const r = await loader.load()
    expect(r.sourceNotes).toContain('worker-failed')
    expect(r.degraded).toBe(false)
  })

  it('全部上游错误码都有稳定映射', async () => {
    const expected = {
      UPSTREAM_TIMEOUT: 'worker-upstream-timeout',
      UPSTREAM_NETWORK: 'worker-upstream-network',
      UPSTREAM_HTTP: 'worker-upstream-http',
      UPSTREAM_BAD_BODY: 'worker-upstream-bad-body',
      UPSTREAM_DEDUP: 'worker-upstream-dedup',
    }
    for (const [code, note] of Object.entries(expected)) {
      const { loader } = makeLoader(async () => { throw Object.assign(new Error('x'), { code }) })
      const r = await loader.load()
      expect(r.sourceNotes).toContain(note)
    }
  })

  it('Retry-After 响应头被消费为秒数并渲染为可读等待建议（不裸露英文头名）', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH,
      status: 200,
      headers: headersOf({ 'x-cache': 'MISS', 'retry-after': '1800' }),
    }))
    const r = await loader.load()
    expect(r.workerCache).toBe('MISS')
    expect(r.retryAfterS).toBe(1800)
    const status = tleStatusCopy({
      count: 40, now: NOW, updatedAt: NOW, tleAge: r.ageMs, tleStatus: r.status, tleSource: 'worker',
      workerCache: r.workerCache, sourceNotes: r.sourceNotes, retryAfterS: r.retryAfterS,
    })
    expect(status.sourceLabel).toBe('数据来源：Worker 服务（本次回源）')
    const retry = status.reasons.find((it) => it.code === 'worker-retry-after')
    expect(retry, '缺少 worker-retry-after 原因项').toBeTruthy()
    expect(retry.text).toContain('30 分钟')
    expect(retry.text).toContain('强制刷新')
    expect(retry.text).not.toMatch(/Retry-After/i)
  })

  it('stale 副本的存放年龄进入可读原因列表（worker-stale-copy）', async () => {
    const { loader } = makeLoader(async () => ({
      text: WORKER_FRESH,
      status: 200,
      headers: headersOf({ 'x-cache': 'STALE', 'x-stale': '1', 'x-stale-age': '123' }),
    }))
    const r = await loader.load()
    expect(r.workerStaleAgeMs).toBe(123000)
    const info = describeTleReasons({
      notes: r.sourceNotes, reasons: r.degradedReasons, workerStaleAgeMs: r.workerStaleAgeMs,
    })
    const stale = info.items.find((it) => it.code === 'worker-stale-copy')
    expect(stale).toBeTruthy()
    expect(stale.text).toContain('该边缘副本已存放')
    expect(stale.text).toContain('2 分钟')
  })

  it('旧响应(无 headers)不产生任何 worker 头相关原因码', async () => {
    const { loader } = makeLoader(async () => ({ text: WORKER_FRESH, status: 200 }))
    const r = await loader.load()
    expect(r.workerCache).toBeNull()
    expect(r.workerStaleAgeMs).toBeNull()
    expect(r.sourceNotes.some((n) => n.startsWith('worker-stale') || n === 'worker-cache-hit')).toBe(false)
  })
})
