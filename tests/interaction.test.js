import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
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
  TLE_REASON_COPY,
  describeTleReasons,
  tleStatusCopy,
  computeViewportInsets,
  applyControlOffset,
  announceFor,
  reconcileSelection,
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

  it('ERROR / STALE_ERROR 用可读等待说明消费 retryAfterS，不裸露英文头名，原因不重复', () => {
    const failed = statusCopy(STATUS.ERROR, { module: 'typhoon', error: '服务暂时不可用（HTTP 503）', retryAfterS: 1800 })
    expect(failed.alert).toBe(true)
    expect(failed.headline).toBe('请求失败：服务暂时不可用（HTTP 503）')
    expect(failed.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(failed.detail).not.toContain('HTTP 503')
    expect(`${failed.headline}${failed.detail}`.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(`${failed.headline}${failed.detail}`).not.toMatch(/Retry-After|X-Cache/i)

    const stale = statusCopy(STATUS.STALE_ERROR, {
      module: 'typhoon', error: '服务暂时不可用（HTTP 503）', updatedAt: NOW - 120e3, now: NOW, retryAfterS: 45,
    })
    expect(stale.alert).toBe(true)
    expect(stale.headline).toBe('刷新失败：服务暂时不可用（HTTP 503）')
    expect(stale.detail).toContain('不是实时数据')
    expect(stale.detail).toContain('上游要求等待约 45 秒后再试')
    expect(`${stale.headline}${stale.detail}`.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(`${stale.headline}${stale.detail}`).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('DEGRADED（首次台风失败切演示数据）同样展示可读等待，原因不重复', () => {
    const degraded = statusCopy(STATUS.DEGRADED, {
      module: 'typhoon', error: '服务暂时不可用（HTTP 503）', retryAfterS: 1800,
    })
    expect(degraded.badge).toBe('演示数据')
    expect(degraded.detail).toContain('已切换为演示数据')
    expect(degraded.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(`${degraded.headline}${degraded.detail}`.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(`${degraded.headline}${degraded.detail}`).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('无效 retryAfterS 不产生等待说明', () => {
    for (const bad of [null, undefined, 0, -5, '', 'abc']) {
      const c = statusCopy(STATUS.ERROR, { module: 'typhoon', error: 'HTTP 503', retryAfterS: bad })
      expect(c.detail, String(bad)).not.toContain('上游要求等待')
      expect(c.detail).not.toMatch(/NaN|undefined|null/)
    }
  })

  it('SNAPSHOT / SNAPSHOT_UPDATING 有 error 时显示失败原因与等待，保持非实时语义', () => {
    const snap = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', error: '服务暂时不可用（HTTP 503）', retryAfterS: 1800,
    })
    expect(snap.badge).toBe('历史快照')
    expect(snap.headline).toContain('非实时')
    expect(snap.detail).toContain('不是实时数据')
    expect(snap.detail).toContain('刷新失败：服务暂时不可用（HTTP 503）')
    expect(snap.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(`${snap.headline}${snap.detail}`.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(`${snap.headline}${snap.detail}`).not.toMatch(/Retry-After|X-Cache/i)

    const updating = statusCopy(STATUS.SNAPSHOT_UPDATING, {
      module: 'typhoon', error: '服务暂时不可用（HTTP 503）', retryAfterS: 45,
    })
    expect(updating.badge).toBe('历史快照')
    expect(updating.detail).toContain('不是实时数据')
    expect(updating.detail).toContain('上次刷新失败：服务暂时不可用（HTTP 503）')
    expect(updating.detail).toContain('上游要求等待约 45 秒后再试')
    expect(`${updating.headline}${updating.detail}`.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)

    const noError = statusCopy(STATUS.SNAPSHOT, { module: 'typhoon' })
    expect(noError.detail).not.toContain('刷新失败')
    expect(statusCopy(STATUS.SNAPSHOT_UPDATING, { module: 'typhoon' }).detail).not.toContain('失败')
  })

  it('typhoon SNAPSHOT + noActive：当前无活跃台风回看文档；error 保留刷新失败与等待且不误导实时', () => {
    const stripAllowedLive = (s) => s.replace(/非实时/g, '').replace(/不是实时数据/g, '')
    const base = statusCopy(STATUS.SNAPSHOT, { module: 'typhoon', noActive: true })
    expect(base.badge).toBe('历史快照')
    expect(base.headline).toBe('当前无活跃台风 · 已停编回看（非实时）')
    expect(base.detail).toContain('当前没有活跃台风')
    expect(base.detail).toContain('以下为最近已停编的台风记录')
    expect(base.detail).toContain('不是实时数据')
    expect(base.detail).not.toContain('刷新失败')
    expect(stripAllowedLive(`${base.headline}${base.detail}`)).not.toContain('实时')

    const failed = statusCopy(STATUS.SNAPSHOT, {
      module: 'typhoon', noActive: true,
      error: '服务暂时不可用（HTTP 503）', retryAfterS: 1800,
    })
    expect(failed.headline).toBe('当前无活跃台风 · 已停编回看（非实时）')
    expect(failed.detail).toContain('当前没有活跃台风')
    expect(failed.detail).toContain('不是实时数据')
    expect(failed.detail).toContain('刷新失败：服务暂时不可用（HTTP 503）')
    expect(failed.detail).toContain('上游要求等待约 30 分钟后再试')
    expect(failed.detail.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(`${failed.headline}${failed.detail}`).not.toMatch(/Retry-After|X-Cache/i)
    expect(stripAllowedLive(`${failed.headline}${failed.detail}`)).not.toContain('实时')

    const updating = statusCopy(STATUS.SNAPSHOT_UPDATING, {
      module: 'typhoon', noActive: true,
      error: '服务暂时不可用（HTTP 503）', retryAfterS: 45,
    })
    expect(updating.badge).toBe('历史快照')
    expect(updating.headline).toContain('当前无活跃台风')
    expect(updating.headline).toContain('非实时')
    expect(updating.detail).toContain('当前没有活跃台风')
    expect(updating.detail).toContain('不是实时数据')
    expect(updating.detail).toContain('上次刷新失败：服务暂时不可用（HTTP 503）')
    expect(updating.detail).toContain('上游要求等待约 45 秒后再试')
    expect(stripAllowedLive(`${updating.headline}${updating.detail}`)).not.toContain('实时')
    expect(statusCopy(STATUS.SNAPSHOT_UPDATING, { module: 'typhoon', noActive: true }).detail)
      .not.toContain('失败')
  })

  it('typhoon SNAPSHOT noActive=false（往年回退/未核实）保留历史快照文案，不误报当前无活跃台风', () => {
    for (const code of [STATUS.SNAPSHOT, STATUS.SNAPSHOT_UPDATING]) {
      for (const ctx of [
        { module: 'typhoon' },
        { module: 'typhoon', noActive: false },
        { module: 'typhoon', noActive: false, error: '服务暂时不可用（HTTP 503）', retryAfterS: 30 },
      ]) {
        const c = statusCopy(code, ctx)
        expect(c.headline).toContain('历史快照')
        expect(c.headline).toContain('非实时')
        expect(`${c.headline}${c.detail}`).not.toContain('当前无活跃台风')
        expect(`${c.headline}${c.detail}`).not.toContain('当前没有活跃台风')
      }
    }
    // 非 typhoon 模块即使误传 noActive 也保持历史快照文案
    for (const code of [STATUS.SNAPSHOT, STATUS.SNAPSHOT_UPDATING]) {
      const other = statusCopy(code, { module: 'quake', noActive: true })
      expect(other.headline).toContain('历史快照')
      expect(other.detail).toBe(code === STATUS.SNAPSHOT
        ? '当前展示的是历史记录，不是实时数据。'
        : '当前显示的是已有快照，不是实时数据；正在后台尝试获取更新。')
      expect(`${other.headline}${other.detail}`).not.toContain('当前无活跃台风')
    }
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

describe('TLE 原因码 → 中文说明', () => {
  const KNOWN = [
    'clock-skew', 'future-reference', 'future-systemic', 'future-outliers-quarantined',
    'snapshot-stale', 'snapshot-expired', 'snapshot-too-old',
    'meta-invalid', 'meta-mismatch', 'no-meta',
    'local-unavailable', 'local-snapshot-stale', 'worker-unavailable', 'worker-failed',
    'worker-older-than-local', 'worker-not-needed', 'too-few-records', 'refresh-failed',
    'upstream-dedup', 'upstream-timeout', 'upstream-network-error', 'upstream-http-error',
    'upstream-corrupt', 'upstream-too-many-future', 'upstream-future-systemic', 'upstream-too-old',
    'empty',
  ]

  it('为架构/构建脚本的稳定原因码都准备了中文文案', () => {
    for (const code of KNOWN) {
      expect(typeof TLE_REASON_COPY[code], code).toBe('string')
      expect(TLE_REASON_COPY[code].length, code).toBeGreaterThan(4)
    }
  })

  it('区分上游去重 / 上游超时 / Worker 失败 / 时钟偏差 / 隔离记录 / 元数据不符', () => {
    expect(TLE_REASON_COPY['upstream-dedup']).toContain('去重')
    expect(TLE_REASON_COPY['upstream-timeout']).toContain('超时')
    expect(TLE_REASON_COPY['worker-failed']).toContain('Worker')
    expect(TLE_REASON_COPY['clock-skew']).toContain('时钟')
    expect(TLE_REASON_COPY['future-outliers-quarantined']).toContain('隔离')
    expect(TLE_REASON_COPY['meta-mismatch']).toContain('元数据')
  })

  it('describeTleReasons 输出中文条目、填充隔离数量、忽略未知码', () => {
    const r = describeTleReasons({
      reasons: ['clock-skew', 'future-outliers-quarantined', 'brand-new-code'],
      notes: ['worker-failed'],
      dropped: [{ norad: '1' }, { norad: '2' }],
    })
    expect(r.items.map((i) => i.code)).toEqual(['clock-skew', 'future-outliers-quarantined', 'worker-failed'])
    expect(r.unknown).toEqual(['brand-new-code'])
    expect(r.lines).toHaveLength(3)
    expect(r.lines.join('；')).toContain('2 条')
  })

  it('describeTleReasons 追加后台刷新失败并容忍脏输入', () => {
    const r = describeTleReasons({ refreshError: 'HTTP 502' })
    expect(r.items.some((i) => i.code === 'refresh-failed')).toBe(true)
    expect(r.lines.join('')).toContain('HTTP 502')
    expect(describeTleReasons().items).toEqual([])
    expect(describeTleReasons({ reasons: null, notes: 'x', dropped: null }).items).toEqual([])
  })
})

describe('tleStatusCopy', () => {
  const base = { count: 16000, now: NOW, updatedAt: NOW - 3600e3, tleAge: 3600e3 }

  it('新鲜且无降级 → 实时', () => {
    const c = tleStatusCopy({ ...base, tleStatus: 'fresh', tleSource: 'worker' })
    expect(c.code).toBe(STATUS.READY)
    expect(c.badge).toBe('实时数据')
    expect(c.live).toBe(true)
    expect(c.headline).toContain('更新于')
  })

  it('stale 副本 / 过期 / last-known-good 一律不得显示实时', () => {
    const cases = [
      { ...base, tleStatus: 'stale', stale: true },
      { ...base, tleStatus: 'expired', stale: true },
      { ...base, tleStatus: 'fresh', meta: { source: 'last-known-good' } },
      { ...base, tleStatus: 'fresh', stale: true, tleSource: 'local' },
    ]
    for (const input of cases) {
      const c = tleStatusCopy(input)
      expect(c.badge).not.toBe('实时数据')
      expect(c.live).toBe(false)
      expect(c.headline).not.toMatch(/^实时/)
      expect(`${c.headline}${c.detail}`).toMatch(/不是实时|非实时|快照/)
    }
  })

  it('降级时给出原因列表且不冒充实时', () => {
    const c = tleStatusCopy({
      ...base, tleStatus: 'fresh', degraded: true,
      degradedReasons: ['clock-skew'], sourceNotes: ['worker-failed'],
    })
    expect(c.code).toBe(STATUS.DEGRADED)
    expect(c.badge).not.toBe('实时数据')
    expect(c.live).toBe(false)
    expect(c.reasons.map((r) => r.code)).toContain('clock-skew')
    // 完整原因只在 reasons / lines（列表渲染），状态块 detail 收敛为一句摘要，避免读屏读两遍
    expect(c.lines.join('；')).toContain('时钟')
    expect(c.detail).not.toContain('时钟')
    expect(c.detail).not.toContain('Worker')
  })

  it('后台刷新失败按"旧副本"表达', () => {
    const c = tleStatusCopy({ ...base, tleStatus: 'stale', stale: true, refreshError: 'HTTP 502' })
    expect([STATUS.STALE_ERROR, STATUS.SNAPSHOT]).toContain(c.code)
    expect(c.live).toBe(false)
    expect(`${c.headline}${c.detail}`).toContain('不是实时数据')
  })

  it('加载中 / 失败 / 无数据', () => {
    expect(tleStatusCopy({ count: 0, loading: true }).code).toBe(STATUS.LOADING)
    expect(tleStatusCopy({ count: 0, error: 'boom' }).code).toBe(STATUS.ERROR)
    expect(tleStatusCopy({ count: 0 }).code).toBe(STATUS.EMPTY)
  })

  it('缺少新字段时按旧字段兜底（向后兼容）', () => {
    const legacy = tleStatusCopy({ count: 10, tleAge: 3600e3, updatedAt: NOW - 3600e3, now: NOW })
    expect(legacy.code).toBe(STATUS.READY)
    const warn = tleStatusCopy({ count: 10, tleWarn: true, tleAge: 30 * 3600e3, updatedAt: NOW - 30 * 3600e3, now: NOW })
    expect(warn.live).toBe(false)
    expect(warn.badge).not.toBe('实时数据')
  })

  it('给出可读的数据来源标签', () => {
    expect(tleStatusCopy({ ...base, tleSource: 'worker' }).sourceLabel).toContain('Worker')
    expect(tleStatusCopy({ ...base, tleSource: 'local' }).sourceLabel).toContain('本地快照')
    expect(tleStatusCopy({ ...base }).sourceLabel).toBeTruthy()
  })

  it('未知原因码不进入文案', () => {
    const c = tleStatusCopy({ ...base, tleStatus: 'fresh', degradedReasons: ['brand-new-code'] })
    expect(c.unknown).toEqual(['brand-new-code'])
    expect(c.reasons).toEqual([])
  })
})

describe('computeViewportInsets', () => {
  const vw = 390
  const vh = 800
  const sheetRect = (h) => ({ width: vw, height: h, left: 0, right: vw, top: vh - h, bottom: vh })

  it('底部面板：面板收起后可视区域与控件内边距都变小', () => {
    const open = computeViewportInsets({ panelRect: sheetRect(368), viewportWidth: vw, viewportHeight: vh, headerHeight: 72 })
    const closed = computeViewportInsets({ panelRect: sheetRect(52), viewportWidth: vw, viewportHeight: vh, headerHeight: 72 })
    expect(open.sheet).toBe(true)
    expect(open.bottom).toBeGreaterThan(closed.bottom)
    expect(open.controlBottom).toBeGreaterThan(closed.controlBottom)
    expect(closed.controlBottom).toBeLessThan(120)
    expect(open.top).toBe(72 + 16)
  })

  it('桌面左侧面板：left 基于面板右边缘，底部控件不做偏移', () => {
    const r = computeViewportInsets({
      panelRect: { width: 368, height: 600, left: 14, right: 382, top: 70, bottom: 670 },
      viewportWidth: 1280, viewportHeight: 800, headerHeight: 56,
    })
    expect(r.sheet).toBe(false)
    expect(r.left).toBe(382 + 24)
    expect(r.controlBottom).toBe(0)
  })

  it('顶栏变两行时 top 跟着真实高度走（不再写死 70）', () => {
    expect(computeViewportInsets({ panelRect: null, viewportWidth: vw, viewportHeight: vh, headerHeight: 96 }).top).toBe(112)
  })

  it('缺少测量时回退到启发式且不抛错', () => {
    const r = computeViewportInsets({})
    expect(r.top).toBeGreaterThan(0)
    expect(r.bottom).toBeGreaterThanOrEqual(0)
    expect(r.left).toBeGreaterThanOrEqual(0)
    expect(r.controlBottom).toBeGreaterThanOrEqual(0)
  })

  it('padding 不会吃掉整张地图', () => {
    const r = computeViewportInsets({ panelRect: sheetRect(790), viewportWidth: vw, viewportHeight: vh, headerHeight: 72 })
    expect(r.bottom).toBeLessThanOrEqual(Math.round(vh * 0.6))
    expect(r.top + r.bottom).toBeLessThan(vh)
  })
})

describe('TLE 原因码契约与 src/hooks、scripts 对齐', () => {
  it('运行期与构建期产出的每个原因码都有中文文案', () => {
    const files = ['src/hooks/tleLoader.js', 'src/hooks/tleStats.js', 'scripts/tle-snapshot.mjs']
    // 元数据来源枚举，不是原因码
    const NOT_REASONS = new Set(['last-known-good'])
    const codes = new Set()
    for (const file of files) {
      const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      for (const m of src.matchAll(/'([a-z][a-z0-9]*(?:-[a-z0-9]+)+)'/g)) {
        if (!NOT_REASONS.has(m[1])) codes.add(m[1])
      }
    }
    expect(codes.size).toBeGreaterThan(15)
    for (const code of codes) {
      expect(typeof TLE_REASON_COPY[code], `缺少原因码文案：${code}`).toBe('string')
    }
  })

  it('Worker stale 副本 / 上游去重 / 记录过少都有明确说法', () => {
    expect(TLE_REASON_COPY['worker-stale-copy']).toContain('不是实时')
    expect(TLE_REASON_COPY['worker-upstream-dedup']).toContain('去重')
    expect(TLE_REASON_COPY['worker-upstream-timeout']).toContain('超时')
    expect(TLE_REASON_COPY['too-few-records']).toContain('记录')
  })
})

describe('applyControlOffset', () => {
  const fakeEl = () => ({ style: { bottom: '', removeProperty(key) { this[key] = '' } } })

  it('把右下控件抬到实测面板之上', () => {
    const el = fakeEl()
    expect(applyControlOffset(el, { controlBottom: 384 })).toBe(true)
    expect(el.style.bottom).toBe('384px')
  })

  it('桌面（controlBottom 为 0）不覆盖样式表，保留安全区内边距', () => {
    const el = fakeEl()
    el.style.bottom = '46vh'
    expect(applyControlOffset(el, { controlBottom: 0 })).toBe(false)
    expect(el.style.bottom).toBe('')
  })

  it('没有测量时清除内联偏移，回退到样式表', () => {
    const el = fakeEl()
    el.style.bottom = '46vh'
    expect(applyControlOffset(el, null)).toBe(false)
    expect(el.style.bottom).toBe('')
    expect(applyControlOffset(null, { controlBottom: 10 })).toBe(false)
  })
})

describe('tleStatusCopy：已有旧快照 + 正在尝试获取更新', () => {
  const stale = {
    count: 16000, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
    tleStatus: 'stale', stale: true, tleSource: 'local',
  }

  it('旧快照 + refreshing → 历史快照（正在尝试更新），绝不实时', () => {
    const c = tleStatusCopy({ ...stale, refreshing: true })
    expect(c.code).toBe(STATUS.SNAPSHOT_UPDATING)
    expect(c.live).toBe(false)
    expect(c.badge).not.toBe('实时数据')
    expect(c.headline).toContain('历史快照')
    expect(c.headline).toContain('正在尝试')
    expect(c.headline).not.toContain('实时数据')
    expect(c.detail).toContain('不是实时数据')
  })

  it('旧快照 + refreshing + Worker 失败 → 历史快照（更新失败）', () => {
    const c = tleStatusCopy({ ...stale, refreshing: true, refreshError: 'HTTP 502' })
    expect(c.code).toBe(STATUS.STALE_ERROR)
    expect(c.live).toBe(false)
    expect(c.badge).not.toBe('实时数据')
    expect(c.headline).toContain('更新失败')
    expect(`${c.headline}${c.detail}`).toContain('不是实时数据')
  })

  it('旧快照 + refreshing + Worker 更旧（保留本地）→ 仍非实时', () => {
    const c = tleStatusCopy({ ...stale, refreshing: true, sourceNotes: ['worker-older-than-local'] })
    expect(c.code).not.toBe(STATUS.REFRESHING)
    expect(c.live).toBe(false)
    expect(c.badge).not.toBe('实时数据')
  })

  it('旧快照 + refreshing + Worker 明确失败（降级码）→ 降级数据，不实时', () => {
    const c = tleStatusCopy({ ...stale, refreshing: true, sourceNotes: ['worker-upstream-timeout'] })
    expect(c.code).toBe(STATUS.DEGRADED)
    expect(c.live).toBe(false)
    expect(c.badge).not.toBe('实时数据')
  })

  it('只有真正 fresh 且无降级时才允许 live', () => {
    const fresh = { count: 16000, now: NOW, updatedAt: NOW - 3600e3, tleAge: 3600e3, tleStatus: 'fresh' }
    expect(tleStatusCopy({ ...fresh, refreshing: true }).code).toBe(STATUS.REFRESHING)
    expect(tleStatusCopy({ ...fresh, refreshing: true }).live).toBe(true)
    expect(tleStatusCopy({ ...fresh, loading: true }).live).toBe(true)
    expect(tleStatusCopy({ ...fresh }).code).toBe(STATUS.READY)
    // 一旦带上任何快照/降级信号，refreshing 也不能把它变回实时
    for (const extra of [{ stale: true }, { tleWarn: true }, { meta: { source: 'last-known-good' } }, { degraded: true }]) {
      const c = tleStatusCopy({ ...fresh, refreshing: true, ...extra })
      expect(c.live, JSON.stringify(extra)).toBe(false)
      expect(c.badge, JSON.stringify(extra)).not.toBe('实时数据')
    }
  })

  it('纯信息性 note（缓存命中 / 无需回源）不会把实时数据说成降级', () => {
    const fresh = { count: 16000, now: NOW, updatedAt: NOW - 3600e3, tleAge: 3600e3, tleStatus: 'fresh' }
    const c = tleStatusCopy({ ...fresh, sourceNotes: ['worker-not-needed', 'worker-cache-hit'] })
    expect(c.code).toBe(STATUS.READY)
    expect(c.live).toBe(true)
  })

  it('statusCopy / shouldAnnounce 覆盖新状态', () => {
    const c = statusCopy(STATUS.SNAPSHOT_UPDATING, { module: 'satellite' })
    expect(c.tone).toBe('warn')
    expect(c.badge).not.toBe('实时数据')
    expect(c.headline).toContain('历史快照')
    expect(c.headline).toContain('正在尝试')
    expect(c.detail).toContain('不是实时数据')
    expect(shouldAnnounce(STATUS.SNAPSHOT, STATUS.SNAPSHOT_UPDATING)).toBe(true)
    expect(shouldAnnounce(STATUS.SNAPSHOT_UPDATING, STATUS.SNAPSHOT_UPDATING)).toBe(false)
  })
})

describe('announceFor（唯一播报口径）', () => {
  it('状态块已用 role=alert 播报时不再重复写入 LiveRegion', () => {
    const st = { alert: true, headline: '刷新失败：HTTP 502' }
    expect(announceFor(st, { modeLabel: '卫星', panelOpen: true })).toBe('')
    expect(announceFor(st, { modeLabel: '卫星', panelOpen: false })).toBe('卫星：刷新失败：HTTP 502')
  })

  it('非 alert 状态照常播报一次，脏输入安全', () => {
    expect(announceFor({ alert: false, headline: '历史快照（非实时）' }, { modeLabel: '卫星', panelOpen: true }))
      .toBe('卫星：历史快照（非实时）')
    expect(announceFor(null, { modeLabel: '卫星' })).toBe('')
    expect(announceFor({}, {})).toBe('')
  })
})

describe('reconcileSelection（数据换新后保持/取消选中）', () => {
  const cur = { norad: '25544', name: 'ISS', lon: 1 }

  it('新一份里仍存在 → 升级为新对象，保持选中', () => {
    const next = { norad: '25544', name: 'ISS', lon: 2 }
    const r = reconcileSelection(cur, [next], { exists: true })
    expect(r.next).toBe(next)
    expect(r.changed).toBe(true)
    expect(r.cleared).toBe(false)
  })

  it('对象没变 → 不动', () => {
    const r = reconcileSelection(cur, [cur], { exists: true })
    expect(r.next).toBe(cur)
    expect(r.changed).toBe(false)
    expect(r.cleared).toBe(false)
  })

  it('新一份里真的不存在 → 明确取消', () => {
    const r = reconcileSelection(cur, [{ norad: '1' }], { exists: false })
    expect(r.next).toBe(null)
    expect(r.cleared).toBe(true)
  })

  it('只是落到地平线以下（列表没有但仍存在）→ 保持选中', () => {
    const r = reconcileSelection(cur, [{ norad: '1' }], { exists: true })
    expect(r.next).toBe(cur)
    expect(r.cleared).toBe(false)
  })

  it('没有选中 / 脏输入安全', () => {
    expect(reconcileSelection(null, [], {}).next).toBe(null)
    expect(reconcileSelection(cur, null, {}).next).toBe(cur)
    expect(reconcileSelection(cur, undefined, undefined).cleared).toBe(false)
  })
})
