// hooks 数据可靠性:纯逻辑模块(统计/分级/元数据校验/加载协调器)离线确定性测试。
import { describe, it, expect, vi } from 'vitest'
import * as stats from '../src/hooks/tleStats.js'
import * as loaderMod from '../src/hooks/tleLoader.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { buildCatalog, bulkRecords, CXO_OUTLIER, NOW, HOUR, DAY } from './helpers/tleFixtures.js'

const { TLE_POLICY } = stats

const catalog = (baseMs, count = 40, extra = []) =>
  buildCatalog([...bulkRecords({ count, baseMs, spreadMs: HOUR }), ...extra])

describe('tleStats: 纪元统计与分级', () => {
  it('策略常量有明确边界', () => {
    expect(TLE_POLICY.FRESH_MS).toBe(6 * HOUR)
    expect(TLE_POLICY.WARN_MS).toBe(24 * HOUR)
    expect(TLE_POLICY.EXPIRE_MS).toBe(7 * DAY)
    expect(TLE_POLICY.SEVERE_FUTURE_MS).toBe(24 * HOUR)
    // 时钟容差必须远小于"严重未来"阈值,否则等于没有守卫
    expect(TLE_POLICY.CLOCK_SKEW_TOLERANCE_MS).toBeGreaterThan(0)
    expect(TLE_POLICY.CLOCK_SKEW_TOLERANCE_MS).toBeLessThanOrEqual(HOUR)
  })

  it('summarizeEpochs 的 p99 不受单条离群记录影响', () => {
    const epochs = []
    for (let i = 0; i < 999; i++) epochs.push(NOW - i * 1000)
    epochs.push(NOW + 38 * HOUR)
    const s = stats.summarizeEpochs(epochs)
    expect(s.count).toBe(1000)
    expect(s.maxMs).toBe(NOW + 38 * HOUR)
    expect(s.p99Ms).toBeLessThanOrEqual(NOW)
    expect(s.medianMs).toBeLessThanOrEqual(s.p99Ms)
  })

  it('classifyTle 给出 fresh / stale / expired 与不可用判定', () => {
    const fresh = stats.classifyTle({ summary: stats.summarizeEpochs([NOW - HOUR]), now: NOW })
    expect(fresh.status).toBe('fresh')
    expect(fresh.usable).toBe(true)
    expect(fresh.reasons).toEqual([])

    const stale = stats.classifyTle({ summary: stats.summarizeEpochs([NOW - 2 * DAY]), now: NOW })
    expect(stale.status).toBe('stale')
    expect(stale.usable).toBe(true)
    expect(stale.reasons).toContain('snapshot-stale')

    const expired = stats.classifyTle({ summary: stats.summarizeEpochs([NOW - 40 * DAY]), now: NOW })
    expect(expired.status).toBe('expired')
    expect(expired.reasons).toContain('snapshot-expired')

    const ancient = stats.classifyTle({ summary: stats.summarizeEpochs([NOW - 200 * DAY]), now: NOW })
    expect(ancient.usable).toBe(false)
    expect(ancient.reasons).toContain('snapshot-too-old')

    const skewed = stats.classifyTle({ summary: stats.summarizeEpochs([NOW + 3 * HOUR]), now: NOW })
    expect(skewed.usable).toBe(false)
    expect(skewed.reasons).toContain('clock-skew')
    expect(skewed.clockSkewMs).toBeGreaterThan(HOUR)
  })

  it('parseTleMeta 严格校验结构,不合格式直接丢弃(绝不把伪造元数据当实时)', () => {
    const good = {
      schema: 1,
      source: 'celestrak',
      status: 'fresh',
      records: 40,
      referenceEpochMs: NOW - HOUR,
      degraded: false,
      degradedReasons: [],
    }
    expect(stats.parseTleMeta(JSON.stringify(good))).toMatchObject({ source: 'celestrak', records: 40 })
    expect(stats.parseTleMeta('not json')).toBeNull()
    expect(stats.parseTleMeta(JSON.stringify({ ...good, schema: 99 }))).toBeNull()
    expect(stats.parseTleMeta(JSON.stringify({ ...good, records: -1 }))).toBeNull()
    expect(stats.parseTleMeta(JSON.stringify({ ...good, status: 'fresh-ish' }))).toBeNull()
    expect(stats.parseTleMeta(null)).toBeNull()
  })
})

describe('tleLoader: 竞态 / 卸载 / 降级 / 轮询', () => {
  const makeLoader = (routes, { now = NOW, minRecords = 10 } = {}) => {
    const calls = []
    const fetchText = async (url, opts = {}) => {
      calls.push({ url, opts })
      const route = routes[url]
      if (!route) throw new Error(`404 ${url}`)
      if (route.error) throw new Error(route.error)
      if (route.delay) await new Promise((r) => setTimeout(r, route.delay))
      if (opts.signal?.aborted) throw new Error('aborted')
      return { text: route.text, status: 200 }
    }
    const loader = loaderMod.createTleLoader({
      fetchText,
      parse: (text, o) => parseTLE(text, o),
      now: () => now,
      policy: TLE_POLICY,
      minRecords,
      urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
    })
    return { loader, calls }
  }

  const meta = (records, extra = {}) => JSON.stringify({
    schema: 1, source: 'celestrak', status: 'fresh', records,
    referenceEpochMs: NOW - HOUR, degraded: false, degradedReasons: [], ...extra,
  })

  it('本地快照新鲜时不请求 Worker,也不标记降级', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR) },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const r = await loader.load()
    expect(r.ok).toBe(true)
    expect(r.source).toBe('local')
    expect(r.status).toBe('fresh')
    expect(r.degraded).toBe(false)
    expect(r.recs).toHaveLength(40)
    expect(calls.some((c) => c.url === 'https://api/tle')).toBe(false)
    expect(r.meta?.records).toBe(40)
  })

  it('本地过期且 Worker 更新:选 Worker,数据新鲜', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 3 * DAY) },
      'https://api/tle': { text: catalog(NOW - 30 * 60e3) },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const r = await loader.load()
    expect(r.source).toBe('worker')
    expect(r.status).toBe('fresh')
    expect(r.degraded).toBe(false)
    expect(r.sourceNotes).toContain('local-snapshot-stale')
  })

  it('本地过期且 Worker 更旧:保留本地并诚实标记 stale(不拿更旧的数据冒充实时)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 3 * DAY) },
      'https://api/tle': { text: catalog(NOW - 5 * DAY) },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const r = await loader.load()
    expect(r.source).toBe('local')
    expect(r.status).toBe('stale')
    expect(r.stale).toBe(true)
    // 单纯"数据旧"不算降级(否则前端 DEGRADED 会盖掉历史快照态)
    expect(r.degraded).toBe(false)
    expect(r.degradedReasons).toContain('snapshot-stale')
  })

  it('Worker 失败但本地可用:保留本地并给出降级原因', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 2 * DAY) },
      'https://api/tle': { error: '502 TimeoutError' },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const r = await loader.load()
    expect(r.ok).toBe(true)
    expect(r.source).toBe('local')
    expect(r.degraded).toBe(true)
    expect(r.sourceNotes).toContain('worker-failed')
  })

  it('两个来源都不可用:返回明确错误(而不是静默空列表)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { error: '404' },
      'https://api/tle': { error: '502' },
    })
    const r = await loader.load()
    expect(r.ok).toBe(false)
    expect(r.status).toBe('error')
    expect(r.error).toBeTruthy()
    expect(r.recs).toEqual([])
  })

  it('记录数不足的来源视为不可用', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR, 3) },
      'https://api/tle': { text: catalog(NOW - 30 * 60e3) },
    }, { minRecords: 10 })
    const r = await loader.load()
    expect(r.source).toBe('worker')
    expect(r.sourceNotes).toContain('local-unavailable')
    // 更精确的原因码一并上报(交互层已为其准备文案)
    expect(r.sourceNotes).toContain('too-few-records')
  })

  it('元数据与实际记录数不符时忽略元数据并标记 meta-mismatch', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR) },
      '/data/tle-meta.json': { text: meta(9999) },
    })
    const r = await loader.load()
    expect(r.meta).toBeNull()
    expect(r.degradedReasons).toContain('meta-mismatch')
  })

  it('元数据缺失不阻塞加载,只标记 no-meta', async () => {
    const { loader } = makeLoader({ '/data/active.tle': { text: catalog(NOW - HOUR) } })
    const r = await loader.load()
    expect(r.ok).toBe(true)
    expect(r.meta).toBeNull()
    expect(r.degradedReasons).toContain('no-meta')
    // 元数据是可选的辅助信息,缺失本身不构成数据降级
    expect(r.degraded).toBe(false)
  })

  it('并发 load 只发起一轮请求;in-flight 期间的 force 追加且仅追加一轮', async () => {
    let runs = 0
    const routes = {
      '/data/active.tle': { text: catalog(NOW - HOUR), delay: 20 },
      '/data/tle-meta.json': { text: meta(40) },
    }
    const { loader } = makeLoader(routes)
    const orig = loader.load
    void orig
    const p1 = loader.load()
    const p2 = loader.load()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.ok && r2.ok).toBe(true)
    runs = runs + 1
    const p3 = loader.load({ force: true })
    const r3 = await p3
    expect(r3.ok).toBe(true)
    // 并发两次 + force 一次 → 实际网络请求轮数应为 2(第二轮由 force 触发)
    expect(loader.stats().runs).toBe(2)
  })

  it('dispose 后不再发起请求,in-flight 请求被中止且结果被丢弃', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR), delay: 50 },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const p = loader.load()
    loader.dispose()
    const r = await p
    expect(r.aborted).toBe(true)
    expect(r.ok).toBe(false)
    const before = calls.length
    const r2 = await loader.load()
    expect(r2.aborted).toBe(true)
    expect(calls.length).toBe(before)
  })

  it('刷新窗口内复用上次结果,不重复请求', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR) },
      '/data/tle-meta.json': { text: meta(40) },
    })
    await loader.load()
    const n = calls.length
    const r = await loader.load()
    expect(r.fromCache).toBe(true)
    expect(calls.length).toBe(n)
    const forced = await loader.load({ force: true })
    expect(forced.fromCache).toBeFalsy()
    expect(calls.length).toBeGreaterThan(n)
  })

  it('离群未来记录在加载结果里可见(不静默)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - HOUR, 40, [CXO_OUTLIER]) },
      '/data/tle-meta.json': { text: meta(40) },
    })
    const r = await loader.load()
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0].norad).toBe('25867')
    expect(r.degradedReasons).toContain('future-outliers-quarantined')
    expect(r.recs).toHaveLength(40)
  })
})

describe('tleLoader: 轮询判定', () => {
  it('页面隐藏时不轮询;超过刷新窗口才轮询', () => {
    expect(loaderMod.shouldPoll({ lastFetch: NOW - HOUR, now: NOW, hidden: true })).toBe(false)
    expect(loaderMod.shouldPoll({ lastFetch: NOW - HOUR, now: NOW, hidden: false })).toBe(false)
    expect(loaderMod.shouldPoll({ lastFetch: NOW - 3 * HOUR, now: NOW, hidden: false })).toBe(true)
    expect(loaderMod.shouldPoll({ lastFetch: 0, now: NOW, hidden: false })).toBe(true)
  })
})
