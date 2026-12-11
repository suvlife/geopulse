// 卫星面板徽标必须消费 status.code：降级 / 历史快照 / 延迟 / 失败 / 空数据一律不得显示「实时」。
//
// 背景：面板过去只看旧字段（loading / error / tleWarn / tleExpired）自己推状态，
// App 通过 status 传进来的原因码契约（degraded / snapshot / snapshot-updating / stale-*）
// 被忽略，于是「数据可信度降级」「历史快照」也会顶着「CelesTrak · 实时」的徽标。
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import SatellitePanel from '../src/components/SatellitePanel.jsx'
import { tleStatusCopy } from '../src/utils/interaction.js'
import { COPY, BADGE_STATES } from '../src/copy.js'

const NOW = 1_700_000_000_000
const noop = () => {}
const sat = { id: '25544', norad: '25544', name: 'ISS', group: 'stations', lon: 100, lat: 20, alt: 420000 }

// 旧字段一律按「一切正常」传：只有 status.code 能把徽标从「实时」拉下来
const render = (over = {}) => renderToStaticMarkup(
  <SatellitePanel
    satellites={[sat]} satinfo={null} selected={null} onSelect={noop}
    visibleGroups={{ stations: true }} setVisibleGroups={noop}
    speed={1} setTimeSpeed={noop} resetTime={noop} simTimeRef={{ current: null }}
    showFootprint setShowFootprint={noop}
    loading={false} progress={0} error={null} updatedAt={NOW}
    tleAge={null} tleWarn={false} tleExpired={false}
    open onToggle={noop} onRetry={noop} onClear={noop}
    {...over}
  />
)

// 面板头部徽标：<span class="badge …">来源 · 状态</span>
const badgeOf = (html) => {
  const m = html.match(/<span class="(badge[^"]*)">([^<]*)<\/span>/)
  return m ? { className: m[1], text: m[2] } : null
}

const FRESH = { count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3, tleStatus: 'fresh', tleSource: 'worker' }
const STALE = { count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3, tleStatus: 'stale', stale: true, tleSource: 'local' }

// status 输入 → 期望的 status.code（由 tleStatusCopy 契约给出，测试只消费不重算）
const CASES = [
  ['降级（数据可信度降级）', { ...FRESH, degraded: true, degradedReasons: ['clock-skew'] }, 'degraded'],
  ['降级（未知原因码）', { ...FRESH, degradedReasons: ['brand-new-code'] }, 'degraded'],
  ['历史快照', { ...STALE }, 'snapshot'],
  ['历史快照 + 后台更新中', { ...STALE, refreshing: true }, 'snapshot-updating'],
  ['旧副本 + 刷新失败', { ...STALE, refreshError: 'HTTP 502' }, 'stale-error'],
  ['数据延迟（时钟偏移）', { ...FRESH, clockSkewMs: 120e3 }, 'stale-delay'],
  ['加载失败（无任何数据）', { count: 0, now: NOW, error: 'HTTP 502' }, 'error'],
  ['加载中', { count: 0, now: NOW, loading: true }, 'loading'],
  ['暂无数据', { count: 0, now: NOW }, 'empty'],
]

// 徽标用词（来源 · 状态 里的「状态」）
const wordOf = (text) => text.split(' · ').pop()

describe('卫星徽标消费 status.code', () => {
  it.each(CASES)('%s：徽标不得出现「实时」', (_label, input, code) => {
    const status = tleStatusCopy(input)
    expect(status.code, _label).toBe(code)
    expect(status.live, _label).toBe(false)

    const badge = badgeOf(render({ status }))
    expect(badge, _label).toBeTruthy()
    // 「实时」只能作为「非实时」的一部分出现：徽标不得声称实时
    expect(wordOf(badge.text), _label).not.toBe(COPY.satellite.badge.live)
    expect(badge.text, _label).not.toContain('实时数据')
    expect(badge.text, _label).toContain(COPY.satellite.source)
    // 徽标用词仍来自闭集（来源 · 状态）
    expect(BADGE_STATES, `${_label} → ${badge.text}`).toContain(wordOf(badge.text))
    // 面板语义属性同样跟随 status.code
    expect(render({ status })).toContain(`data-status="${code}"`)
  })

  it.each([
    ['实时', { ...FRESH }, 'ready'],
    ['刷新中（实时）', { ...FRESH, refreshing: true }, 'refreshing'],
  ])('%s：只有这两个状态才允许显示「实时」', (_label, input, code) => {
    const status = tleStatusCopy(input)
    expect(status.code, _label).toBe(code)
    const badge = badgeOf(render({ status }))
    expect(badge.text, _label).toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.live}`)
    expect(badge.className, _label).toContain('live')
  })

  it('status.code 认不出来时按「非实时」兜底，绝不冒充实时', () => {
    const badge = badgeOf(render({ status: { code: 'brand-new-status', badgeClass: 'badge demo' } }))
    expect(wordOf(badge.text)).not.toBe(COPY.satellite.badge.live)
    expect(badge.text).not.toContain('实时数据')
  })

  it('过期快照仍显示「已过期」而不是「实时」', () => {
    const status = tleStatusCopy({ ...STALE, tleExpired: true })
    const badge = badgeOf(render({ status, tleExpired: true }))
    expect(badge.text).toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.expired}`)
  })

  it('不传 status 时保持旧字段行为（向后兼容）', () => {
    expect(badgeOf(render()).text).toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.live}`)
    expect(badgeOf(render({ tleWarn: true })).text).toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.stale}`)
    expect(badgeOf(render({ tleExpired: true, tleWarn: true })).text).toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.expired}`)
    expect(badgeOf(render({ error: 'tle-unavailable', satellites: [] })).text)
      .toBe(`${COPY.satellite.source} · ${COPY.satellite.badge.failed}`)
  })
})
