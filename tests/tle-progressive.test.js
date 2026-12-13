// 渐进呈现契约(第三轮):本地快照"可用但过期"时必须先交给 UI 渲染,
// 再在后台回源 Worker —— 首屏不得被 Worker 回源阻塞。
//
// 铁律:
//   1) 本地可用(fresh/stale/expired)且仍需回源时,onLocal 必须在 Worker 完成前被调用;
//      本地 fresh / 本地不可用 / 缓存命中时不调用。
//   2) 部分结果与最终结果同形状(字段集合完全一致),不得让 UI 猜。
//   3) Worker 更新 → 升级;Worker 失败 / 更旧 → 保留本地并如实记原因码(不得标成实时)。
//   4) hook 层:部分结果应用后 loading=false / refreshing=true 且数据非空;
//      最终结果被 abort / 失败 / 与本地同一份数据时,已渲染数据与状态不得被清空或改写。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TLE_POLICY } from '../src/hooks/tleStats.js'
import { createTleLoader, createLoadTracker, isSameDataset } from '../src/hooks/tleLoader.js'
import { createTleRunFlow } from '../src/hooks/tleRunFlow.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

const URLS = { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' }
const catalog = (baseMs, count = 40) =>
  buildCatalog(bulkRecords({ count, baseMs, spreadMs: HOUR }))

const LOCAL_STALE = catalog(NOW - 3 * DAY)
const LOCAL_FRESH = catalog(NOW - HOUR)
const WORKER_FRESH = catalog(NOW - 30 * 60e3)
const WORKER_OLDER = catalog(NOW - 5 * DAY)

const metaText = (records) => JSON.stringify({
  schema: 1, source: 'celestrak', status: 'fresh', records,
  referenceEpochMs: NOW - HOUR, degraded: false, degradedReasons: [],
})

const deferred = () => {
  let resolve, reject
  const p = new Promise((res, rej) => { resolve = res; reject = rej })
  return { p, resolve, reject }
}

// 让出事件循环,让"已经 resolve 的本地请求"走完后续同步/微任务
const flush = () => new Promise((r) => setTimeout(r, 0))

const makeLoader = (routes, { gate } = {}) => {
  const calls = []
  const loader = createTleLoader({
    fetchText: async (url, opts = {}) => {
      calls.push({ url, timeoutMs: opts?.timeoutMs })
      const route = routes[url]
      if (!route) throw new Error(`404 ${url}`)
      if (route.gate) await route.gate.p
      if (route.error) throw route.error
      if (opts.signal?.aborted) throw new Error('aborted')
      return { text: route.text, status: 200, headers: { get: () => null } }
    },
    parse: (t, o) => parseTLE(t, o),
    now: () => NOW,
    policy: TLE_POLICY,
    minRecords: 10,
    urls: URLS,
  })
  return { loader, calls }
}

describe('tleLoader: 渐进呈现(onLocal)', () => {
  it('本地 stale:onLocal 在 Worker 完成之前就被调用,且给出可用数据', async () => {
    const gate = deferred()
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const p = loader.load({ onLocal: (partial) => seen.push(partial) })
    await flush()
    // Worker 仍在途:本地那份必须已经交付
    expect(seen).toHaveLength(1)
    expect(seen[0].ok).toBe(true)
    expect(seen[0].source).toBe('local')
    expect(seen[0].status).toBe('stale')
    expect(seen[0].stale).toBe(true)
    expect(seen[0].recs).toHaveLength(40)
    expect(seen[0].partial).toBe(true)
    // 不得把旧数据标成实时
    expect(seen[0].degraded).toBe(false)
    expect(seen[0].degradedReasons).toContain('snapshot-stale')
    gate.resolve()
    const final = await p
    expect(final.source).toBe('worker')
    expect(final.partial).toBe(false)
  })

  it('本地 expired:同样先交付(过期快照可用,只是要诚实标注)', async () => {
    const gate = deferred()
    const { loader } = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 47 * DAY) },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const p = loader.load({ onLocal: (partial) => seen.push(partial) })
    await flush()
    expect(seen).toHaveLength(1)
    expect(seen[0].status).toBe('expired')
    expect(seen[0].stale).toBe(true)
    expect(seen[0].degradedReasons).toContain('snapshot-expired')
    gate.resolve()
    await p
  })

  it('部分结果与最终结果同形状(字段集合完全一致)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const final = await loader.load({ onLocal: (partial) => seen.push(partial) })
    expect(seen).toHaveLength(1)
    expect(Object.keys(seen[0]).sort()).toEqual(Object.keys(final).sort())
    expect(Object.keys(seen[0]).sort()).toContain('partial')
  })

  it('本地 fresh:不调用 onLocal,也不回源 Worker(维持既有语义)', async () => {
    const { loader, calls } = makeLoader({
      '/data/active.tle': { text: LOCAL_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const r = await loader.load({ onLocal: (partial) => seen.push(partial) })
    expect(seen).toHaveLength(0)
    expect(r.source).toBe('local')
    expect(r.sourceNotes).toContain('worker-not-needed')
    expect(calls.some((c) => c.url === URLS.worker)).toBe(false)
  })

  it('本地不可用(404 / 记录数不足):不调用 onLocal,继续等 Worker', async () => {
    const missing = makeLoader({
      '/data/active.tle': { error: new Error('404') },
      'https://api/tle': { text: WORKER_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seenA = []
    const r1 = await missing.loader.load({ onLocal: (p) => seenA.push(p) })
    expect(seenA).toHaveLength(0)
    expect(r1.source).toBe('worker')

    const tooFew = makeLoader({
      '/data/active.tle': { text: catalog(NOW - 3 * DAY, 3) },
      'https://api/tle': { text: WORKER_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seenB = []
    const r2 = await tooFew.loader.load({ onLocal: (p) => seenB.push(p) })
    expect(seenB).toHaveLength(0)
    expect(r2.source).toBe('worker')
    expect(r2.sourceNotes).toContain('too-few-records')
  })

  it('Worker 更新:最终结果升级为 Worker 那份并按其分级', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const r = await loader.load({ onLocal: (p) => seen.push(p) })
    expect(seen[0].source).toBe('local')
    expect(r.source).toBe('worker')
    expect(r.status).toBe('fresh')
    expect(r.stale).toBe(false)
    expect(r.sourceNotes).toContain('local-snapshot-stale')
    expect(r.partial).toBe(false)
  })

  it('Worker 失败:保留本地并如实记录稳定原因码(不得标成实时)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { error: Object.assign(new Error('502'), { status: 502, code: 'UPSTREAM_TIMEOUT' }) },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const r = await loader.load({ onLocal: (p) => seen.push(p) })
    expect(seen).toHaveLength(1)
    expect(r.ok).toBe(true)
    expect(r.source).toBe('local')
    expect(r.stale).toBe(true)
    // 来源失败只是备注:数据本身是 3 天前的"非实时"快照,不构成可信度降级
    expect(r.degraded).toBe(false)
    expect(r.sourceNotes).toContain('worker-upstream-timeout')
    // 最终结果与已交付的本地那份是同一份数据
    expect(isSameDataset(seen[0], r)).toBe(true)
  })

  it('Worker 更旧:保留本地,记 worker-older-than-local,不拿更旧的数据冒充实时', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_OLDER },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const r = await loader.load({ onLocal: (p) => seen.push(p) })
    expect(r.source).toBe('local')
    expect(r.sourceNotes).toContain('worker-older-than-local')
    expect(r.stale).toBe(true)
    expect(isSameDataset(seen[0], r)).toBe(true)
  })

  it('缓存命中(fromCache)不调用 onLocal(没有新的本地请求发生)', async () => {
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    await loader.load()
    const seen = []
    const r = await loader.load({ onLocal: (p) => seen.push(p) })
    expect(r.fromCache).toBe(true)
    expect(seen).toHaveLength(0)
  })

  it('dispose 中止:已交付的本地部分结果不受影响,最终结果为 aborted', async () => {
    const gate = deferred()
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seen = []
    const p = loader.load({ onLocal: (partial) => seen.push(partial) })
    await flush()
    expect(seen).toHaveLength(1)
    loader.dispose()
    gate.resolve()
    const r = await p
    expect(r.aborted).toBe(true)
    expect(r.ok).toBe(false)
    expect(seen).toHaveLength(1)
  })

  it('并发合并:合并进来的调用方同样拿到 onLocal;force 只追加一轮', async () => {
    const gate = deferred()
    const { loader } = makeLoader({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const seenA = []
    const seenB = []
    const p1 = loader.load({ onLocal: (p) => seenA.push(p) })
    const p2 = loader.load({ onLocal: (p) => seenB.push(p) })
    await flush()
    expect(seenA).toHaveLength(1)
    expect(seenB).toHaveLength(1)
    gate.resolve()
    await Promise.all([p1, p2])
    expect(loader.stats().runs).toBe(1)

    const follow = []
    const p3 = loader.load({ force: true, onLocal: (p) => follow.push(p) })
    await flush()
    expect(follow).toHaveLength(1)
    await p3
    expect(loader.stats().runs).toBe(2)
  })
})

describe('isSameDataset:是否同一份数据', () => {
  it('来源 / 参考纪元 / 记录数都一致才算同一份', () => {
    const base = { source: 'local', referenceEpochMs: 1, recs: [1, 2, 3] }
    expect(isSameDataset(base, { ...base })).toBe(true)
    expect(isSameDataset(base, { ...base, source: 'worker' })).toBe(false)
    expect(isSameDataset(base, { ...base, referenceEpochMs: 2 })).toBe(false)
    expect(isSameDataset(base, { ...base, recs: [1, 2] })).toBe(false)
    expect(isSameDataset(null, base)).toBe(false)
    expect(isSameDataset(base, null)).toBe(false)
  })
})

// 接线守卫:hook 的状态机必须走 createTleRunFlow(渐进呈现 + 部分结果立即应用)。
// 一旦有人直接在 hook 里 await loader.load(...),首屏又会退回"被 Worker 回源阻塞"。
describe('useSatellites 接线守卫', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../src/hooks/useSatellites.js', import.meta.url)),
    'utf8',
  )

  it('hook 必须通过 createTleRunFlow 编排一轮加载', () => {
    expect(src).toMatch(/createTleRunFlow/)
    expect(src).not.toMatch(/loader\.load\(/)
  })

  it('applyResult 必须支持 keepFrame(同一份数据不得重置推算帧)', () => {
    expect(src).toMatch(/keepFrame/)
  })
})

describe('createTleRunFlow:hook 侧状态机', () => {
  const makeHarness = (routes, { gate } = {}) => {
    const { loader } = makeLoader(routes, { gate })
    const state = { applied: [], flags: [], begin: [], fatal: [], refreshFailed: [], hasData: false }
    const flow = createTleRunFlow({
      loader,
      tracker: createLoadTracker(),
      apply: (r, opts = {}) => {
        state.applied.push({ r, keepFrame: Boolean(opts.keepFrame) })
        if (r.recs?.length) state.hasData = true
      },
      hasData: () => state.hasData,
      setFlags: (f) => state.flags.push(f),
      isAlive: () => true,
      beginRound: (info) => state.begin.push(info),
      onRefreshFailed: (r) => state.refreshFailed.push(r),
      onFatalError: (r) => state.fatal.push(r),
      settleProgress: () => {},
    })
    return { loader, flow, state }
  }

  it('本地已应用 + Worker 仍在途:loading=false / refreshing=true 且数据非空', async () => {
    const gate = deferred()
    const { flow, state } = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const p = flow.run(false)
    await flush()
    expect(state.applied).toHaveLength(1)
    expect(state.hasData).toBe(true)
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: true })
    gate.resolve()
    await p
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: false })
  })

  it('Worker 升级:重新应用新数据(不保留旧帧)', async () => {
    const { flow, state } = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    await flow.run(false)
    expect(state.applied).toHaveLength(2)
    expect(state.applied[1].r.source).toBe('worker')
    expect(state.applied[1].keepFrame).toBe(false)
  })

  it('Worker 更旧 / 失败:同一份数据只更新状态,不得重置推算帧', async () => {
    const older = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_OLDER },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    await older.flow.run(false)
    expect(older.state.applied).toHaveLength(2)
    expect(older.state.applied[1].keepFrame).toBe(true)

    const failed = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { error: new Error('502') },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    await failed.flow.run(false)
    expect(failed.state.applied).toHaveLength(2)
    expect(failed.state.applied[1].keepFrame).toBe(true)
    expect(failed.state.fatal).toHaveLength(0)
  })

  it('最终结果被 abort:已渲染数据不得被清空,也不得改写成加载失败', async () => {
    const gate = deferred()
    const { loader, flow, state } = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const p = flow.run(false)
    await flush()
    expect(state.hasData).toBe(true)
    loader.dispose()
    gate.resolve()
    await p
    expect(state.applied).toHaveLength(1) // 只有本地那一份
    expect(state.hasData).toBe(true)
    expect(state.fatal).toHaveLength(0)
    expect(state.refreshFailed).toHaveLength(0)
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: false })
  })

  it('已有数据时整轮失败:走刷新失败路径,不得覆盖成加载失败', async () => {
    const ok = makeHarness({
      '/data/active.tle': { text: LOCAL_FRESH },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    await ok.flow.run(false)
    expect(ok.state.hasData).toBe(true)

    // 第二轮两个来源都不可用:此时手上已有数据
    const broken = makeHarness({
      '/data/active.tle': { error: new Error('404') },
      'https://api/tle': { error: new Error('502') },
    })
    broken.state.hasData = true
    await broken.flow.run(true)
    expect(broken.state.refreshFailed).toHaveLength(1)
    expect(broken.state.fatal).toHaveLength(0)
  })

  it('部分结果应用后,后续轮次的失败也不得清空数据', async () => {
    const gate = deferred()
    const { flow, state } = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { error: new Error('502') },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    void gate
    await flow.run(false)
    expect(state.hasData).toBe(true)
    expect(state.fatal).toHaveLength(0)
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: false })
  })

  it('并发轮次:第一轮结束不得清掉 refreshing', async () => {
    const gate = deferred()
    const { flow, state } = makeHarness({
      '/data/active.tle': { text: LOCAL_STALE },
      'https://api/tle': { text: WORKER_FRESH, gate },
      '/data/tle-meta.json': { text: metaText(40) },
    })
    const p1 = flow.run(false)
    const p2 = flow.run(true)
    gate.resolve()
    await p1
    // 第一轮结束,但 force 追加的那一轮仍在跑
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: true })
    await p2
    expect(state.flags.at(-1)).toEqual({ loading: false, refreshing: false })
  })
})
