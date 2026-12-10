import { describe, it, expect } from 'vitest'
import {
  MODES,
  modeIndex,
  STATUS,
  STALE_MS,
  resolveDataStatus,
  statusCopy,
  shouldAnnounce,
  fmtAgeZh,
  describeSelection,
  rovingIndex,
  cycleValue,
  panelToggleCopy,
  prefersReducedMotion,
  flyDuration,
  shouldAnimatePulse,
  resultCountCopy,
  emptyHint,
} from '../src/utils/interaction.js'

const NOW = 1_700_000_000_000

describe('MODES', () => {
  it('keeps the five modules in the existing tab order', () => {
    expect(MODES.map((m) => m.id)).toEqual(['typhoon', 'quake', 'flight', 'satellite', 'ship'])
    expect(MODES).toHaveLength(5)
  })

  it('keeps Chinese labels and exposes an index lookup', () => {
    expect(MODES.map((m) => m.label)).toEqual(['台风', '地震', '航班', '卫星', '船舶'])
    expect(modeIndex('ship')).toBe(4)
    expect(modeIndex('typhoon')).toBe(0)
    expect(modeIndex('nope')).toBe(-1)
  })
})

describe('resolveDataStatus', () => {
  it('reports loading only while nothing has arrived yet', () => {
    expect(resolveDataStatus({ loading: true, count: 0 })).toBe(STATUS.LOADING)
    expect(resolveDataStatus({ connecting: true, count: 0 })).toBe(STATUS.LOADING)
    expect(resolveDataStatus({ loading: true, count: 12 })).toBe(STATUS.REFRESHING)
  })

  it('separates "request failed with no data" from "failed but old data kept"', () => {
    expect(resolveDataStatus({ error: 'USGS 503', count: 0 })).toBe(STATUS.ERROR)
    // 重试中也要保留失败语义，不能把"正在重试"说成"加载中"
    expect(resolveDataStatus({ error: 'USGS 503', loading: true, count: 0 })).toBe(STATUS.ERROR)
    expect(resolveDataStatus({ error: 'USGS 503', count: 40 })).toBe(STATUS.STALE_ERROR)
  })

  it('marks demo fallback and historical snapshots as non-live', () => {
    expect(resolveDataStatus({ demo: true, count: 400 })).toBe(STATUS.DEGRADED)
    expect(resolveDataStatus({ degraded: true, count: 400 })).toBe(STATUS.DEGRADED)
    expect(resolveDataStatus({ demo: true, error: 'boom', count: 400 })).toBe(STATUS.DEGRADED)
    expect(resolveDataStatus({ snapshot: true, count: 2 })).toBe(STATUS.SNAPSHOT)
  })

  it('distinguishes empty result from failure', () => {
    expect(resolveDataStatus({ count: 0 })).toBe(STATUS.EMPTY)
    expect(resolveDataStatus({ count: Number.NaN })).toBe(STATUS.EMPTY)
    expect(resolveDataStatus({ count: 3 })).toBe(STATUS.READY)
  })

  it('detects delayed data by explicit flag or by age', () => {
    expect(resolveDataStatus({ count: 3, stale: true })).toBe(STATUS.STALE_DELAY)
    expect(resolveDataStatus({ count: 3, updatedAt: NOW - 10 * 60e3, now: NOW, staleMs: 5 * 60e3 }))
      .toBe(STATUS.STALE_DELAY)
    expect(resolveDataStatus({ count: 3, updatedAt: NOW - 60e3, now: NOW, staleMs: 5 * 60e3 }))
      .toBe(STATUS.READY)
    // staleMs 传 null 表示该模块不用时间戳判延迟（如卫星走 TLE 纪元）
    expect(resolveDataStatus({ count: 3, updatedAt: NOW - 99 * 3600e3, now: NOW, staleMs: null }))
      .toBe(STATUS.READY)
  })

  it('lets staleness win over an in-flight refresh', () => {
    expect(resolveDataStatus({ count: 3, stale: true, refreshing: true })).toBe(STATUS.STALE_DELAY)
    expect(resolveDataStatus({ count: 3, refreshing: true })).toBe(STATUS.REFRESHING)
  })
})

describe('statusCopy', () => {
  const ctx = { module: 'quake', error: 'USGS 503', updatedAt: NOW - 120e3, now: NOW }

  it('describes live data with a timestamp', () => {
    const c = statusCopy(STATUS.READY, ctx)
    expect(c.tone).toBe('live')
    expect(c.badge).toBe('实时数据')
    expect(c.badgeClass).toContain('badge live')
    expect(c.headline).toContain('更新于')
    expect(c.alert).toBe(false)
  })

  it('never calls stale / degraded / snapshot data live', () => {
    for (const s of [STATUS.STALE_ERROR, STATUS.STALE_DELAY, STATUS.DEGRADED, STATUS.SNAPSHOT, STATUS.ERROR, STATUS.EMPTY, STATUS.LOADING]) {
      const c = statusCopy(s, ctx)
      expect(c.badge).not.toBe('实时数据')
      expect(c.headline).not.toMatch(/^实时/)
    }
  })

  it('says old data is not live', () => {
    const c = statusCopy(STATUS.STALE_ERROR, ctx)
    expect(c.alert).toBe(true)
    expect(c.headline).toContain('USGS 503')
    expect(c.detail).toContain('不是实时数据')
    expect(c.badgeClass).toContain('badge')
  })

  it('flags delayed data with an age', () => {
    const c = statusCopy(STATUS.STALE_DELAY, { ...ctx, updatedAt: NOW - 8 * 60e3 })
    expect(c.headline).toContain('数据延迟')
    expect(c.headline).toContain('8 分钟')
    expect(c.alert).toBe(false)
  })

  it('marks demo fallback and snapshot explicitly', () => {
    expect(statusCopy(STATUS.DEGRADED, ctx).badge).toBe('演示数据')
    expect(statusCopy(STATUS.DEGRADED, ctx).headline).toContain('非实时')
    expect(statusCopy(STATUS.SNAPSHOT, ctx).badge).toBe('历史快照')
    expect(statusCopy(STATUS.SNAPSHOT, ctx).detail).toContain('不是实时')
  })

  it('explains empty vs failed differently', () => {
    const empty = statusCopy(STATUS.EMPTY, { module: 'flight' })
    expect(empty.badge).toBe('暂无数据')
    expect(empty.detail).toBe(emptyHint('flight'))
    const err = statusCopy(STATUS.ERROR, { module: 'flight', error: 'HTTP 500' })
    expect(err.badge).toBe('加载失败')
    expect(err.headline).toContain('HTTP 500')
    expect(err.detail).toContain('尚未获取到任何数据')
  })

  it('tolerates missing context', () => {
    expect(() => statusCopy(STATUS.READY)).not.toThrow()
    expect(() => statusCopy(undefined)).not.toThrow()
    expect(statusCopy(undefined).badge).toBeTruthy()
  })
})

describe('shouldAnnounce', () => {
  it('stays quiet for routine refresh churn', () => {
    expect(shouldAnnounce(STATUS.READY, STATUS.READY)).toBe(false)
    expect(shouldAnnounce(STATUS.READY, STATUS.REFRESHING)).toBe(false)
    expect(shouldAnnounce(STATUS.LOADING, STATUS.LOADING)).toBe(false)
    expect(shouldAnnounce(STATUS.READY, STATUS.LOADING)).toBe(false)
    expect(shouldAnnounce(STATUS.READY, null)).toBe(false)
  })

  it('announces meaningful transitions only', () => {
    expect(shouldAnnounce(STATUS.LOADING, STATUS.READY)).toBe(true)
    expect(shouldAnnounce(STATUS.READY, STATUS.STALE_DELAY)).toBe(true)
    expect(shouldAnnounce(STATUS.READY, STATUS.ERROR)).toBe(true)
    expect(shouldAnnounce(STATUS.READY, STATUS.EMPTY)).toBe(true)
    expect(shouldAnnounce(STATUS.READY, STATUS.DEGRADED)).toBe(true)
  })
})

describe('fmtAgeZh', () => {
  it('formats seconds, minutes, hours and days', () => {
    expect(fmtAgeZh(30_000)).toBe('30 秒')
    expect(fmtAgeZh(5 * 60e3)).toBe('5 分钟')
    expect(fmtAgeZh(2 * 3600e3)).toBe('2 小时')
    expect(fmtAgeZh(3 * 86400e3)).toBe('3 天')
  })

  it('is defensive about bad input', () => {
    expect(fmtAgeZh(Number.NaN)).toBe('未知时长')
    expect(fmtAgeZh(-1)).toBe('未知时长')
    expect(fmtAgeZh(undefined)).toBe('未知时长')
  })
})

describe('describeSelection', () => {
  it('describes each module selection for the live region', () => {
    expect(describeSelection('quake', { mag: 5.2, place: '台湾花莲', depth: 10.4 }))
      .toContain('M5.2')
    expect(describeSelection('quake', { mag: 5.2, place: '台湾花莲', depth: 10.4 }))
      .toContain('台湾花莲')
    expect(describeSelection('flight', { callsign: 'CA123', type: 'A320' })).toContain('CA123')
    expect(describeSelection('satellite', { name: 'ISS', norad: '25544' })).toContain('25544')
    expect(describeSelection('ship', { name: 'EVER GIVEN', mmsi: 353136000 })).toContain('353136000')
    expect(describeSelection('typhoon', { name: '梅花' })).toContain('梅花')
  })

  it('is defensive about partial or missing data', () => {
    expect(describeSelection('quake', {})).toContain('已选中地震')
    expect(describeSelection('flight', {})).toContain('已选中航班')
    expect(describeSelection('unknown', {})).toContain('已选中')
    expect(describeSelection('quake', null)).toBe('')
    expect(describeSelection(null, null)).toBe('')
  })
})

describe('rovingIndex', () => {
  it('wraps around for arrow keys', () => {
    expect(rovingIndex(0, 'ArrowRight', 5)).toBe(1)
    expect(rovingIndex(4, 'ArrowRight', 5)).toBe(0)
    expect(rovingIndex(0, 'ArrowLeft', 5)).toBe(4)
    expect(rovingIndex(2, 'ArrowDown', 5)).toBe(3)
    expect(rovingIndex(2, 'ArrowUp', 5)).toBe(1)
  })

  it('supports Home / End', () => {
    expect(rovingIndex(3, 'Home', 5)).toBe(0)
    expect(rovingIndex(1, 'End', 5)).toBe(4)
  })

  it('ignores keys that must keep their native behaviour', () => {
    for (const k of ['Tab', 'Enter', ' ', 'Escape', 'a', 'PageDown']) {
      expect(rovingIndex(0, k, 5)).toBe(-1)
    }
    expect(rovingIndex(0, 'ArrowRight', 0)).toBe(-1)
    expect(rovingIndex(Number.NaN, 'ArrowRight', 3)).toBe(1)
  })
})

describe('cycleValue', () => {
  it('cycles through a list', () => {
    expect(cycleValue([1, 2, 4], 1)).toBe(2)
    expect(cycleValue([1, 2, 4], 4)).toBe(1)
    expect(cycleValue([1, 2, 4], 99)).toBe(1)
    expect(cycleValue([], 7)).toBe(7)
    expect(cycleValue(null, 7)).toBe(7)
  })
})

describe('panelToggleCopy', () => {
  it('describes the collapse / expand action', () => {
    expect(panelToggleCopy(true, '地震')).toEqual({ text: '收起', label: '收起地震面板', expanded: true })
    expect(panelToggleCopy(false, '地震')).toEqual({ text: '展开', label: '展开地震面板', expanded: false })
  })
})

describe('reduced motion', () => {
  it('reads the media query defensively', () => {
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: true }) })).toBe(true)
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: false }) })).toBe(false)
    expect(prefersReducedMotion({})).toBe(false)
    expect(prefersReducedMotion(null)).toBe(false)
    expect(prefersReducedMotion({ matchMedia: () => { throw new Error('x') } })).toBe(false)
  })

  it('removes camera animation and pulse loops', () => {
    expect(flyDuration(900, true)).toBe(0)
    expect(flyDuration(900, false)).toBe(900)
    expect(shouldAnimatePulse(true, false)).toBe(false)
    expect(shouldAnimatePulse(false, true)).toBe(false)
    expect(shouldAnimatePulse(false, false)).toBe(true)
  })
})

describe('resultCountCopy', () => {
  it('reports totals, filters and truncation', () => {
    expect(resultCountCopy({ shown: 120, total: 120, unit: '架' })).toBe('共 120 架')
    expect(resultCountCopy({ shown: 5, total: 120, query: 'CA', unit: '架' })).toBe('筛选出 5 架')
    expect(resultCountCopy({ shown: 300, total: 300, limit: 100, unit: '颗' }))
      .toBe('共 300 颗，仅显示前 100 颗')
  })
})

describe('emptyHint / STALE_MS', () => {
  it('gives every module a Chinese empty hint', () => {
    for (const m of MODES) {
      const h = emptyHint(m.id)
      expect(typeof h).toBe('string')
      expect(h.length).toBeGreaterThan(4)
    }
    expect(emptyHint('nope')).toBeTruthy()
  })

  it('defines a stale threshold per module', () => {
    for (const m of MODES) {
      expect(typeof STALE_MS[m.id]).toBe('number')
      expect(STALE_MS[m.id]).toBeGreaterThan(0)
    }
    expect(STALE_MS.flight).toBeLessThan(STALE_MS.typhoon)
  })
})
