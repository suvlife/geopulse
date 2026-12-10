// hooks 契约回归:parseTLE 必须剔除并显式报告严重未来纪元记录,
// 并提供稳健统计量(前端不能再被单条离群记录骗成"刚刚更新")。
import { describe, it, expect } from 'vitest'
import { parseTLE, tleEpochMs } from '../src/hooks/useSatellites.js'
import { buildCatalog, bulkRecords, CXO_OUTLIER, NOW, HOUR, DAY } from './helpers/tleFixtures.js'

const healthy = bulkRecords({ count: 40, baseMs: NOW - 2 * HOUR, spreadMs: HOUR })

describe('parseTLE 未来纪元防护', () => {
  it('严重未来纪元记录(>now+24h)不得进入 recs,且必须被显式报告', () => {
    const text = buildCatalog([...healthy, CXO_OUTLIER])
    const { recs, dropped } = parseTLE(text, { now: NOW })
    expect(recs).toHaveLength(40)
    expect(dropped).toHaveLength(1)
    expect(dropped[0].norad).toBe('25867')
    expect(dropped[0].name).toBe('CXO')
    expect(dropped[0].epochMs).toBeGreaterThan(NOW + DAY)
  })

  it('容差内的轻微超前(时钟偏差)不得被误删', () => {
    const text = buildCatalog([...healthy, { satnum: 70001, name: 'SKEWED', epochMs: NOW + 30 * 60e3 }])
    const { recs, dropped } = parseTLE(text, { now: NOW })
    expect(recs).toHaveLength(41)
    expect(dropped).toHaveLength(0)
  })

  it('返回稳健统计量:参考纪元用 p99,epochMax 不再被离群记录污染', () => {
    const text = buildCatalog([...healthy, CXO_OUTLIER])
    const r = parseTLE(text, { now: NOW })
    expect(r.epochRef).toBe(r.epochP99)
    expect(r.epochMax).toBeLessThanOrEqual(NOW)
    expect(r.epochMedian).toBeLessThanOrEqual(r.epochP99)
    expect(r.epochP99).toBeLessThanOrEqual(r.epochMax)
    // p99 必须落在主体区间内,而不是被单点离群拉走
    expect(NOW - r.epochP99).toBeLessThan(3 * HOUR)
  })

  it('主体整体超前时暴露 clockSkewMs,供前端明确降级', () => {
    const text = buildCatalog(bulkRecords({ count: 20, baseMs: NOW + 2 * HOUR, spreadMs: HOUR }))
    const r = parseTLE(text, { now: NOW })
    expect(r.clockSkewMs).toBeGreaterThan(HOUR)
    expect(r.recs.length).toBe(20)
  })

  it('向后兼容:默认参数下 recs/epochMax 语义不变,CRLF 正常解析', () => {
    const text = buildCatalog(healthy)
    const r = parseTLE(text)
    expect(r.recs).toHaveLength(40)
    expect(r.epochMax).toBeGreaterThan(0)
    expect(Number.isFinite(r.epochP99)).toBe(true)
    // 既有测试依赖的 tleEpochMs 行为不变
    expect(Number.isNaN(tleEpochMs('not a tle'))).toBe(true)
  })

  it('坏行仍然被跳过而不是抛异常', () => {
    const r = parseTLE('BAD\n1 x\n2 y\n\n\n', { now: NOW })
    expect(r.recs).toHaveLength(0)
  })
})
