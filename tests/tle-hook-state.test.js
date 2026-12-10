// hook 加载状态机:refreshing/loading 不得被"较早那一轮"的结束清零,
// 缓存命中的结果不得重新应用(否则会重置 SGP4 推算帧并造成画面跳变)。
import { describe, it, expect } from 'vitest'
import { createLoadTracker, shouldApplyResult, createTleLoader } from '../src/hooks/tleLoader.js'
import { TLE_POLICY } from '../src/hooks/tleStats.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { NOW, HOUR, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

describe('createLoadTracker:并发轮次的状态', () => {
  it('force 排队期间,第一轮结束不得清掉 refreshing', () => {
    const t = createLoadTracker()
    t.begin()
    t.begin()
    expect(t.pending).toBe(2)
    t.end()
    expect(t.pending).toBe(1)
    expect(t.flags({ hasData: true })).toEqual({ loading: false, refreshing: true })
    t.end()
    expect(t.pending).toBe(0)
    expect(t.flags({ hasData: true })).toEqual({ loading: false, refreshing: false })
  })

  it('没有数据时是 loading;数据到达后同一轮内切换为 refreshing', () => {
    const t = createLoadTracker()
    t.begin()
    expect(t.flags({ hasData: false })).toEqual({ loading: true, refreshing: false })
    expect(t.flags({ hasData: true })).toEqual({ loading: false, refreshing: true })
    t.end()
    expect(t.flags({ hasData: true })).toEqual({ loading: false, refreshing: false })
  })

  it('end 不会把计数压到负数(重复结束/异常路径)', () => {
    const t = createLoadTracker()
    t.end()
    t.end()
    expect(t.pending).toBe(0)
    t.begin()
    t.end()
    t.end()
    expect(t.pending).toBe(0)
  })

  it('空闲时既不 loading 也不 refreshing', () => {
    const t = createLoadTracker()
    expect(t.flags({ hasData: true })).toEqual({ loading: false, refreshing: false })
    expect(t.flags({ hasData: false })).toEqual({ loading: false, refreshing: false })
  })
})

describe('shouldApplyResult:结果是否需要重新应用', () => {
  it('缓存命中不得重新应用(避免重置推算帧与状态抖动)', () => {
    expect(shouldApplyResult({ ok: true, fromCache: true })).toBe(false)
  })
  it('正常成功结果需要应用', () => {
    expect(shouldApplyResult({ ok: true, fromCache: false })).toBe(true)
  })
  it('失败 / 中止 / 空结果不应用', () => {
    expect(shouldApplyResult({ ok: false })).toBe(false)
    expect(shouldApplyResult({ ok: true, aborted: true })).toBe(false)
    expect(shouldApplyResult(null)).toBe(false)
    expect(shouldApplyResult(undefined)).toBe(false)
  })
})

describe('loader + tracker:force 合并语义与 UI 状态一致', () => {
  it('in-flight 期间 force:第一轮完成时仍有第二轮在跑,refreshing 保持', async () => {
    const text = buildCatalog(bulkRecords({ count: 40, baseMs: NOW - HOUR }))
    let runs = 0
    const loader = createTleLoader({
      fetchText: async (url) => {
        if (url === '/data/tle-meta.json') throw new Error('404')
        runs++
        await new Promise((r) => setTimeout(r, 20))
        return { text, status: 200 }
      },
      parse: (t, o) => parseTLE(t, o),
      now: () => NOW,
      policy: TLE_POLICY,
      minRecords: 10,
      urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
    })
    const tracker = createLoadTracker()

    tracker.begin()
    const p1 = loader.load()
    tracker.begin()
    const p2 = loader.load({ force: true })

    await p1
    tracker.end()
    // 第一轮已结束,但 force 追加的那一轮仍在跑 → UI 必须仍是 refreshing
    expect(tracker.flags({ hasData: true }).refreshing).toBe(true)

    await p2
    tracker.end()
    expect(tracker.flags({ hasData: true }).refreshing).toBe(false)
    // 实际只跑了两轮(并发合并 + 一轮 force),不是三轮
    expect(runs).toBe(2)
    expect(loader.stats().runs).toBe(2)
  })
})
