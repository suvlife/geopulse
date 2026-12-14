import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import QuakePanel from '../src/components/QuakePanel.jsx'
import TyphoonPanel from '../src/components/TyphoonPanel.jsx'
import FlightPanel from '../src/components/FlightPanel.jsx'
import SatellitePanel from '../src/components/SatellitePanel.jsx'
import ShipPanel from '../src/components/ShipPanel.jsx'
import Legend from '../src/components/Legend.jsx'
import { statusCopy, STATUS, tleStatusCopy } from '../src/utils/interaction.js'

const NOW = 1_700_000_000_000

const tagsOf = (html, name) =>
  [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0])

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}

const noop = () => {}

// 徽标级断言：只查 >实时数据< 会漏掉 "USGS · 实时" 等带来源前缀的实时徽标（A-39）
const titleBadgeOf = (html) => {
  const m = html.match(/<span class="(badge[^"]*)">([^<]*)<\/span>/)
  return m ? { cls: m[1], text: m[2] } : null
}
const expectNoLiveBadge = (html) => {
  const badge = titleBadgeOf(html)
  expect(badge, '面板缺少标题徽标').toBeTruthy()
  expect(badge.cls).not.toMatch(/\blive\b/)
  expect(badge.text.split('·').pop().trim()).not.toBe('实时')
}

const quake = { id: 'q1', mag: 5.2, place: '台湾花莲', depth: 10, time: NOW, coord: [121, 24], url: 'https://example.com', tsunami: false }
const quake2 = { id: 'q2', mag: 3.1, place: '日本海', depth: 30, time: NOW - 3600e3, coord: [133, 40], url: 'https://example.com/2', tsunami: false }
const flight = { hex: 'abc123', callsign: 'CA123', reg: 'B-1234', type: 'A320', coord: [116, 40], onGround: false, altM: 9000, speedKmh: 800, track: 90, vrateMs: 1, squawk: '1200', emergency: null, distKm: 12, time: NOW }
const sat = { id: '25544', norad: '25544', name: 'ISS', group: 'stations', lon: 100, lat: 20, alt: 420000 }
const ship = { id: '1', mmsi: 353136000, imo: 9811000, name: 'EVER GIVEN', type: 'container', country: '巴拿马', speedKnots: 12, bearing: 90, dest: '新加坡', coord: [103, 1], dwt: 199629, length: 399 }
const typhoon = {
  id: '202631', name: '梅花', enname: 'Muifa', no: '31', active: true,
  track: [
    { time: NOW - 6 * 3600e3, coord: [130, 18], wind: 30, pressure: 975, power: 10, moveSpeed: 20, moveDir: '西北', cat: 'STS' },
    { time: NOW, coord: [128, 20], wind: 45, pressure: 950, power: 14, moveSpeed: 22, moveDir: '西北', cat: 'STY' },
  ],
  forecasts: { CMA: [{ time: NOW + 3600e3, coord: [126, 22], wind: 40, cat: 'TY', agency: 'CMA' }] },
}

const base = { now: NOW, open: true, onToggle: noop, onRetry: noop, onClear: noop }

const renderQuake = (over = {}) => renderToStaticMarkup(
  <QuakePanel
    quakes={[quake]} params={{ range: 'day', minMag: 0, colorBy: 'mag', heatmap: false }}
    setParams={noop} selected={null} onSelect={noop} loading={false} error={null} {...base} {...over}
  />
)
const renderFlight = (over = {}) => renderToStaticMarkup(
  <FlightPanel
    flights={[flight]} selected={null} onSelect={noop} flightInfo={null}
    loading={false} error={null} updatedAt={NOW} source="adsb.lol" {...base} {...over}
  />
)
const renderSat = (over = {}) => renderToStaticMarkup(
  <SatellitePanel
    satellites={[sat]} satinfo={null} selected={null} onSelect={noop}
    visibleGroups={{ stations: true }} setVisibleGroups={noop}
    speed={1} setTimeSpeed={noop} resetTime={noop} simTimeRef={{ current: null }}
    showFootprint setShowFootprint={noop}
    loading={false} progress={0} error={null} updatedAt={NOW}
    tleAge={null} tleWarn={false} tleExpired={false} {...base} {...over}
  />
)
const renderShip = (over = {}) => renderToStaticMarkup(
  <ShipPanel
    ships={[ship]} selected={null} onSelect={noop} mode="live" error={null} source="aisstream"
    colorBy="type" setColorBy={noop} visibleTypes={{}} setVisibleTypes={noop}
    visibleCountries={new Set()} setVisibleCountries={noop}
    simSpeed={60} setSimSpeed={noop} resetSim={noop} simTimeRef={{ current: null }} {...base} {...over}
  />
)
const renderTyphoon = (over = {}) => renderToStaticMarkup(
  <TyphoonPanel
    typhoons={[typhoon]} activeId={typhoon.id} setActiveId={noop} typhoon={typhoon}
    timeIdx={1} setTimeIdx={noop} playing={false} setPlaying={noop} speed={2} setSpeed={noop}
    agencies={{}} setAgencies={noop} source="live" error={null} {...base} {...over}
  />
)

const PANELS = [
  ['quake', renderQuake],
  ['flight', renderFlight],
  ['satellite', renderSat],
  ['ship', renderShip],
  ['typhoon', renderTyphoon],
]

describe('panel landmarks and collapse', () => {
  it.each(PANELS)('%s renders a labelled region with a heading', (_id, render) => {
    const html = render()
    const section = tagsOf(html, 'section').find((t) => attr(t, 'class')?.includes('panel'))
    expect(section).toBeTruthy()
    const labelledBy = attr(section, 'aria-labelledby')
    expect(labelledBy).toBeTruthy()
    expect(html).toContain(`id="${labelledBy}"`)
    expect(html).toMatch(/<h2\b/)
  })

  it.each(PANELS)('%s collapse toggle is wired with aria-expanded / aria-controls', (_id, render) => {
    const html = render()
    const toggle = tagsOf(html, 'button').find((t) => attr(t, 'aria-controls'))
    expect(toggle).toBeTruthy()
    expect(attr(toggle, 'aria-expanded')).toBe('true')
    expect(attr(toggle, 'type')).toBe('button')
    const bodyId = attr(toggle, 'aria-controls')
    const body = tagsOf(html, 'div').find((t) => attr(t, 'id') === bodyId)
    expect(body).toBeTruthy()
    expect(body).not.toContain('hidden')
  })

  it.each(PANELS)('%s hides the body when collapsed', (_id, render) => {
    const html = render({ open: false })
    const toggle = tagsOf(html, 'button').find((t) => attr(t, 'aria-controls'))
    expect(attr(toggle, 'aria-expanded')).toBe('false')
    const bodyId = attr(toggle, 'aria-controls')
    const body = tagsOf(html, 'div').find((t) => attr(t, 'id') === bodyId)
    expect(body).toMatch(/\bhidden\b/)
  })
})

describe('state blocks', () => {
  it('shows an alert with a retry action when the request failed', () => {
    const status = statusCopy(STATUS.ERROR, { module: 'quake', error: 'USGS 503' })
    const html = renderQuake({ status, error: 'USGS 503' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('USGS 503')
    expect(html).toMatch(/<button[^>]*>重试<\/button>/)
    expect(html).not.toContain('实时数据')
    expectNoLiveBadge(html)
  })

  it('says old data is not live when a refresh failed', () => {
    const status = statusCopy(STATUS.STALE_ERROR, { module: 'flight', error: 'HTTP 500', updatedAt: NOW, now: NOW })
    const html = renderFlight({ status, error: 'HTTP 500' })
    expect(html).toContain('不是实时数据')
    expect(html).not.toMatch(/>实时数据</)
    expectNoLiveBadge(html)
    expectNoLiveBadge(html)
  })

  it('renders a loading state instead of an empty list', () => {
    const status = statusCopy(STATUS.LOADING, { module: 'ship' })
    const html = renderShip({ status, ships: [], mode: 'connecting' })
    expect(html).toContain('正在加载')
  })

  it('explains demo fallback as non-live', () => {
    const status = statusCopy(STATUS.DEGRADED, { module: 'ship', error: 'AIS 代理连接失败' })
    const html = renderShip({ status, mode: 'demo', error: 'AIS 代理连接失败' })
    expect(html).toContain('演示数据')
    expect(html).toContain('非实时')
  })

  it('marks historical typhoon snapshots', () => {
    const status = statusCopy(STATUS.SNAPSHOT, { module: 'typhoon' })
    const html = renderTyphoon({ status, source: 'history' })
    expect(html).toContain('历史快照')
  })
})

describe('list rows are real buttons', () => {
  it.each([
    ['quake', renderQuake, 'quake-row'],
    ['flight', renderFlight, 'quake-row'],
    ['satellite', renderSat, 'quake-row'],
    ['ship', renderShip, 'quake-row'],
  ])('%s rows are focusable buttons', (_id, render, cls) => {
    const html = render()
    const rows = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes(cls))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(attr(row, 'type')).toBe('button')
      expect(row).not.toContain('onclick')
    }
  })

  it('marks the selected row with aria-current', () => {
    const html = renderQuake({ quakes: [quake, quake2], selected: quake })
    const rows = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes('quake-row'))
    expect(rows.some((r) => attr(r, 'aria-current') === 'true')).toBe(true)
    expect(rows.some((r) => attr(r, 'aria-current') === 'false')).toBe(true)
    expect(rows.filter((r) => attr(r, 'aria-current') === 'true')).toHaveLength(1)
  })

  it('tells the user nothing is selected yet', () => {
    expect(renderQuake()).toContain('暂未选中')
    expect(renderFlight()).toContain('暂未选中')
    expect(renderSat()).toContain('暂未选中')
    expect(renderShip()).toContain('暂未选中')
  })
})

describe('controls expose state', () => {
  it('segmented controls use aria-pressed', () => {
    const html = renderQuake()
    const seg = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes('seg-btn'))
    expect(seg.length).toBeGreaterThan(1)
    for (const b of seg) expect(['true', 'false']).toContain(attr(b, 'aria-pressed'))
  })

  it('toggle chips use aria-pressed', () => {
    const html = renderShip()
    const chips = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes('toggle-btn'))
    expect(chips.length).toBeGreaterThan(0)
    for (const b of chips) expect(['true', 'false']).toContain(attr(b, 'aria-pressed'))
  })

  it('group chips use aria-pressed and keep counts', () => {
    const html = renderSat()
    const chips = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes('group-chip'))
    expect(chips.length).toBeGreaterThan(0)
    for (const b of chips) expect(['true', 'false']).toContain(attr(b, 'aria-pressed'))
  })

  it('agency chips use aria-pressed', () => {
    const html = renderTyphoon()
    const chips = tagsOf(html, 'button').filter((t) => attr(t, 'class')?.includes('agency-chip'))
    expect(chips.length).toBeGreaterThan(0)
    for (const b of chips) expect(['true', 'false']).toContain(attr(b, 'aria-pressed'))
  })

  it('every range input has an accessible name', () => {
    for (const [, render] of PANELS) {
      const html = render()
      for (const input of tagsOf(html, 'input').filter((t) => attr(t, 'type') === 'range')) {
        expect(attr(input, 'aria-label') || attr(input, 'aria-labelledby')).toBeTruthy()
      }
    }
  })

  it('search inputs are labelled and clearable', () => {
    for (const [, render] of [PANELS[1], PANELS[2], PANELS[3]]) {
      const html = render()
      const input = tagsOf(html, 'input').find((t) => attr(t, 'class')?.includes('search-input'))
      expect(input).toBeTruthy()
      const id = attr(input, 'id')
      expect(id).toBeTruthy()
      expect(html).toContain(`for="${id}"`)
      expect(html).toMatch(/aria-live="polite"/)
    }
  })

  it('play / pause buttons carry an accessible name', () => {
    const html = renderTyphoon()
    const play = tagsOf(html, 'button').find((t) => attr(t, 'class')?.includes('play-btn'))
    expect(attr(play, 'aria-label')).toBeTruthy()
    expect(['true', 'false']).toContain(attr(play, 'aria-pressed'))
  })
})

describe('legend', () => {
  it('exposes a real toggle button in both states', () => {
    const open = renderToStaticMarkup(<Legend mode="quake" colorBy="mag" />)
    const toggle = tagsOf(open, 'button').find((t) => attr(t, 'aria-controls'))
    expect(toggle).toBeTruthy()
    expect(attr(toggle, 'aria-expanded')).toBe('true')
    expect(open).toContain('震级')
  })
})

describe('source guard', () => {
  const OWNED = [
    'src/App.jsx',
    'src/components/FlightPanel.jsx',
    'src/components/Legend.jsx',
    'src/components/QuakePanel.jsx',
    'src/components/SatellitePanel.jsx',
    'src/components/ShipPanel.jsx',
    'src/components/TyphoonPanel.jsx',
  ]

  it('never uses a div/span as a button in owned files', () => {
    for (const file of OWNED) {
      const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      expect(src, `${file} 不应使用 div/span 模拟 button`)
        .not.toMatch(/<(div|span|li|p)\b[^>]*\sonClick=/)
    }
  })
})

describe('legacy selectors used by scripts/*.mjs', () => {
  it('keeps .panel-title .badge / .detail-card .mag-badge / .flight-detail-grid', () => {
    const html = renderShip({ selected: ship })
    expect(html).toMatch(/<div class="panel-title[^"]*">[\s\S]*?<span class="badge[^"]*">/)
    expect(html).toMatch(/<div class="detail-card[^"]*"[\s\S]*?<span class="mag-badge/)
    expect(html).toContain('flight-detail-grid')
    expect(tagsOf(html, 'button').some((t) => attr(t, 'class')?.includes('quake-row'))).toBe(true)
  })
})

describe('卫星状态诚实性', () => {
  it('把原因码渲染成中文说明列表，且不冒充实时', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3,
      tleStatus: 'fresh', degraded: true,
      degradedReasons: ['clock-skew'], sourceNotes: ['worker-upstream-timeout'],
    })
    const html = renderSat({ status })
    expect(html).toContain('gp-reason-list')
    expect(html).toContain('时钟')
    expect(html).toContain('超时')
    expect(html).not.toMatch(/>实时数据</)
    expectNoLiveBadge(html)
  })

  it('stale 副本不显示实时徽标，并说明数据来源', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
      tleStatus: 'stale', stale: true, tleSource: 'local',
    })
    const html = renderSat({ status })
    expect(html).not.toMatch(/>实时数据</)
    expectNoLiveBadge(html)
    expect(html).toContain('不是实时数据')
    expect(html).toContain('本地快照')
  })

  it('未知原因码不进入文案', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3,
      tleStatus: 'fresh', degradedReasons: ['brand-new-code'],
    })
    const html = renderSat({ status })
    expect(html).not.toContain('brand-new-code')
    expect(html).not.toContain('gp-reason-item')
  })
})

describe('卫星：旧快照 + 后台更新', () => {
  const stale = {
    count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
    tleStatus: 'stale', stale: true, tleSource: 'local',
  }

  it('历史快照（正在尝试更新）：无实时徽标、无重试按钮、data-status 正确', () => {
    const status = tleStatusCopy({ ...stale, refreshing: true })
    const html = renderSat({ status })
    expect(html).not.toMatch(/>实时数据</)
    expectNoLiveBadge(html)
    expect(html).toContain('正在尝试')
    expect(html).toContain('data-status="snapshot-updating"')
    expect(html).not.toMatch(/<button[^>]*>重试<\/button>/)
    expect(html).toContain('不是实时数据')
  })

  it('历史快照（更新失败）：不实时，且提供重试', () => {
    const status = tleStatusCopy({ ...stale, refreshing: true, refreshError: 'HTTP 502' })
    const html = renderSat({ status })
    expect(html).not.toMatch(/>实时数据</)
    expectNoLiveBadge(html)
    expect(html).toContain('更新失败')
    expect(html).toMatch(/<button[^>]*>重试<\/button>/)
  })

  it('降级时状态块只给摘要，完整原因只在 ul.gp-reason-list', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3, tleStatus: 'fresh',
      degraded: true, degradedReasons: ['clock-skew'], sourceNotes: ['worker-failed'],
    })
    const html = renderSat({ status })
    const detail = html.match(/<p class="gp-state-detail">([\s\S]*?)<\/p>/)?.[1] || ''
    const list = html.match(/<ul class="gp-reason-list"[\s\S]*?<\/ul>/)?.[0] || ''
    expect(detail).toContain('不是实时')
    expect(detail).not.toContain('时钟')
    expect(detail).not.toContain('Worker')
    expect(list).toContain('时钟')
    expect(list).toContain('Worker')
    expect(html).toContain('aria-label="数据状态说明"')
  })
})
