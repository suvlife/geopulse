// 前端修复项的 SSR / 首帧行为回归（node 环境无 DOM，effect / 事件通过源码守卫另行锁定）。
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'

import App from '../src/App.jsx'
import Legend from '../src/components/Legend.jsx'
import QuakePanel from '../src/components/QuakePanel.jsx'
import TyphoonPanel from '../src/components/TyphoonPanel.jsx'
import FlightPanel from '../src/components/FlightPanel.jsx'
import SatellitePanel from '../src/components/SatellitePanel.jsx'
import ShipPanel from '../src/components/ShipPanel.jsx'
import { ErrorFallback } from '../src/main.jsx'
import { statusCopy, STATUS, tleStatusCopy } from '../src/utils/interaction.js'
import { COPY } from '../src/copy.js'

const NOW = 1_700_000_000_000
const noop = () => {}

const tagsOf = (html, name) =>
  [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0])

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}

const titleBadgeOf = (html) => {
  const m = html.match(/<span class="(badge[^"]*)">([^<]*)<\/span>/)
  return m ? { cls: m[1], text: m[2] } : null
}

const originalWindow = globalThis.window
const setWindow = (hash) => {
  globalThis.window = {
    innerWidth: 1440,
    location: { hash, pathname: '/', search: '' },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  }
}

afterEach(() => {
  if (originalWindow === undefined) delete globalThis.window
  else globalThis.window = originalWindow
})

const quake = { id: 'q1', mag: 5.2, place: '台湾花莲', depth: 10, time: NOW, coord: [121, 24], url: 'https://example.com', tsunami: false }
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

// ── A-15 首帧路由：SSR 初始 state 直接来自 hash，不先渲染默认台风 ─────
describe('A-15 App 首帧路由（SSR）', () => {
  const appMode = (html) => {
    const div = tagsOf(html, 'div').find((t) => attr(t, 'class') === 'app')
    return div ? attr(div, 'data-mode') : null
  }
  const selectedTab = (html) => {
    const tabs = tagsOf(html, 'button').filter((t) => attr(t, 'role') === 'tab')
    return tabs.filter((t) => attr(t, 'aria-selected') === 'true').map((t) => attr(t, 'id'))
  }

  it('#/module/quake 首帧即地震模块（tab、tabpanel、data-mode 一致）', () => {
    setWindow('#/module/quake')
    const html = renderToStaticMarkup(<App />)
    expect(appMode(html)).toBe('quake')
    expect(selectedTab(html)).toEqual(['gp-tab-quake'])
    const tabpanel = tagsOf(html, 'div').find((t) => attr(t, 'id') === 'gp-tabpanel')
    expect(attr(tabpanel, 'aria-labelledby')).toBe('gp-tab-quake')
    expect(html).toMatch(/<div[^>]*class="map"[^>]*>/)
  })

  it('其他模块 #/module/ship 与 legacy #ship 都能直达', () => {
    setWindow('#/module/ship')
    expect(appMode(renderToStaticMarkup(<App />))).toBe('ship')
    setWindow('#ship')
    expect(appMode(renderToStaticMarkup(<App />))).toBe('ship')
    setWindow('#/module/flight')
    expect(selectedTab(renderToStaticMarkup(<App />))).toEqual(['gp-tab-flight'])
  })

  it('非法 hash / 未知模块回到默认台风；guide hash 不污染模块首帧', () => {
    for (const hash of ['', '#', '#/module/nope', '#/guide/nope', '#/source/usgs']) {
      setWindow(hash)
      expect(appMode(renderToStaticMarkup(<App />)), hash).toBe('typhoon')
    }
    setWindow('#/guide/faq')
    expect(appMode(renderToStaticMarkup(<App />))).toBe('typhoon')
  })

  it('skip link 指向 #gp-main，main 可编程聚焦；标题/状态/图例无“左侧列表”旧文案', () => {
    setWindow('#/module/quake')
    const html = renderToStaticMarkup(<App />)
    const skip = tagsOf(html, 'a').find((t) => attr(t, 'class')?.includes('gp-skip-link'))
    expect(attr(skip, 'href')).toBe('#gp-main')
    const main = tagsOf(html, 'main').find((t) => attr(t, 'id') === 'gp-main')
    expect(attr(main, 'tabindex')).toBe('-1')
    expect(html).not.toContain('左侧列表')
  })
})

// ── A-02 / A-39 面板徽标：只有 ready/refreshing 能显示“实时” ──────────
describe('A-02 面板徽标诚实性（强化 A-39 弱断言）', () => {
  it('非实时状态的面板徽标带非 live 类且状态词不是“实时”', () => {
    const cases = [
      ['quake stale-error', renderQuake, statusCopy(STATUS.STALE_ERROR, { module: 'quake', updatedAt: NOW, now: NOW }), /非实时|暂无数据|旧数据|加载失败/],
      ['flight stale-error', renderFlight, statusCopy(STATUS.STALE_ERROR, { module: 'flight', error: 'HTTP 500', updatedAt: NOW, now: NOW }), /非实时/],
      ['flight degraded', renderFlight, statusCopy(STATUS.DEGRADED, { module: 'flight', error: 'x', updatedAt: NOW, now: NOW }), /非实时|演示数据/],
      ['ship degraded', renderShip, statusCopy(STATUS.DEGRADED, { module: 'ship', error: 'AIS 代理连接失败' }), /演示数据/],
      ['typhoon snapshot', renderTyphoon, statusCopy(STATUS.SNAPSHOT, { module: 'typhoon' }), /已停编|历史快照|非实时/],
      ['typhoon degraded', renderTyphoon, statusCopy(STATUS.DEGRADED, { module: 'typhoon', error: 'x', updatedAt: NOW, now: NOW }), /演示数据/],
    ]
    for (const [name, render, status, wordRe] of cases) {
      const html = render({ status })
      const badge = titleBadgeOf(html)
      expect(badge, `${name} 缺少标题徽标`).toBeTruthy()
      expect(badge.cls, name).not.toMatch(/\blive\b/)
      const word = badge.text.split('·').pop().trim()
      expect(word, `${name} 徽标冒充实时：${badge.text}`).not.toBe('实时')
      expect(word, name).toMatch(wordRe)
      // 状态块仍然说明不是实时；data-live 不冒充 true
      expect(html, name).not.toContain('data-live="true"')
    }
  })

  it('空数据徽标显示暂无数据，不显示实时', () => {
    const status = statusCopy(STATUS.EMPTY, { module: 'quake' })
    const html = renderQuake({ status, quakes: [] })
    const badge = titleBadgeOf(html)
    expect(badge).toBeTruthy()
    expect(badge.cls).not.toMatch(/\blive\b/)
    expect(badge.text.split('·').pop().trim()).toBe('暂无数据')
  })

  it('卫星 stale / 过期也不显示实时徽标（data-live=false 或缺失）', () => {
    const stale = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
      tleStatus: 'stale', stale: true, tleSource: 'local',
    })
    const html = renderSat({ status: stale })
    const badge = titleBadgeOf(html)
    expect(badge).toBeTruthy()
    expect(badge.cls).not.toMatch(/\blive\b/)
    expect(badge.text).not.toMatch(/·\s*实时$/)
    expect(html).toContain('不是实时数据')
  })

  it('相反：ready 状态仍显示实时徽标（避免把测试放松成“永远不实时”）', () => {
    const status = statusCopy(STATUS.READY, { module: 'quake', updatedAt: NOW, now: NOW })
    const html = renderQuake({ status })
    const badge = titleBadgeOf(html)
    expect(badge).toBeTruthy()
    expect(badge.cls).toMatch(/\blive\b/)
    expect(badge.text.endsWith('实时')).toBe(true)
    expect(html).toContain('data-tone="live"')
  })
})

// ── A-27 / A-28 抽屉把手与详情焦点落点 ────────────────────────────────
describe('A-27 抽屉把手（SSR）', () => {
  it.each(PANELS)('%s 把手是带无障碍名称的真实按钮，展开/收起文案随状态变化', (_id, render) => {
    const openHtml = render()
    const openHandle = tagsOf(openHtml, 'button').find((t) => attr(t, 'class')?.includes('gp-sheet-handle'))
    expect(openHandle).toBeTruthy()
    expect(attr(openHandle, 'type')).toBe('button')
    expect(attr(openHandle, 'aria-hidden')).toBeNull()
    expect(attr(openHandle, 'aria-label')).toContain('向下拖动收起')
    expect(attr(openHandle, 'aria-label')).toContain('点击收起')

    const closedHtml = render({ open: false })
    const closedHandle = tagsOf(closedHtml, 'button').find((t) => attr(t, 'class')?.includes('gp-sheet-handle'))
    expect(closedHandle).toBeTruthy()
    expect(attr(closedHandle, 'aria-label')).toContain('向上拖动展开')
    expect(attr(closedHandle, 'aria-label')).toContain('点击展开')
  })
})

describe('A-28 详情卡可编程聚焦（tabindex=-1）', () => {
  it('五个面板的详情区都带 data-gp-detail 与 tabindex="-1"', () => {
    const cases = [
      ['quake', renderQuake({ selected: quake })],
      ['flight', renderFlight({ selected: flight.hex })],
      ['satellite', renderSat({ selected: sat })],
      ['ship', renderShip({ selected: ship })],
      ['typhoon', renderTyphoon()],
    ]
    for (const [name, html] of cases) {
      const detail = html.match(/<[^>]*\bdata-gp-detail\b[^>]*>/)
      expect(detail, `${name} 缺少 data-gp-detail`).toBeTruthy()
      expect(attr(detail[0], 'tabindex'), name).toBe('-1')
    }
  })
})

// ── A-40 图例回退与冗余编码 ────────────────────────────────────────────
describe('A-40 Legend 图例状态与第二编码说明', () => {
  it('热力图失败时图例回退为散点口径（震级），不再展示热力色阶', () => {
    const html = renderToStaticMarkup(<Legend mode="quake" colorBy="mag" heatmap heatmapState="failed" />)
    expect(html).toContain('震级（热力回退）')
    expect(html).toContain(COPY.common.heatmap.fallbackNote)
    expect(html).toContain('已回退为散点')
    expect(html).toContain('M&lt;3')
    expect(html).not.toContain('地震热力')
    expect(html).not.toContain('颜色越暖')
  })

  it('深度着色 + 热力失败 → 深度色阶 + 深度回退说明（并保留白色外圈说明）', () => {
    const html = renderToStaticMarkup(<Legend mode="quake" colorBy="depth" heatmap heatmapState="failed" />)
    expect(html).toContain('震源深度（热力回退）')
    expect(html).toContain(COPY.common.heatmap.fallbackNoteDepth)
    expect(html).toContain('&lt;10km')
    expect(html).toContain('白色外圈 = 深度 ≥70 km')
    expect(html).not.toContain('地震热力')
  })

  it('热力图加载中追加说明，就绪后显示正常热力色阶', () => {
    const loading = renderToStaticMarkup(<Legend mode="quake" colorBy="mag" heatmap heatmapState="loading" />)
    expect(loading).toContain('地震热力')
    expect(loading).toContain(COPY.common.heatmap.loadingNote)
    expect(loading).toContain('稀疏')
    expect(loading).not.toContain('已回退为散点')

    const ready = renderToStaticMarkup(<Legend mode="quake" colorBy="mag" heatmap heatmapState="ready" />)
    expect(ready).toContain('地震热力')
    expect(ready).not.toContain(COPY.common.heatmap.loadingNote)
    expect(ready).not.toContain('已回退为散点')
  })

  it('非热力模式显示散点色阶与第二编码说明（高度/船型/星群/深度）', () => {
    const flightLegend = renderToStaticMarkup(<Legend mode="flight" />)
    expect(flightLegend).toContain('飞行高度')
    expect(flightLegend).toContain('颜色与图标大小均表示高度')
    expect(flightLegend).not.toContain('地震热力')

    const shipType = renderToStaticMarkup(<Legend mode="ship" shipColorBy="type" />)
    expect(shipType).toContain('图标大小 = 船型')
    const shipSpeed = renderToStaticMarkup(<Legend mode="ship" shipColorBy="speed" />)
    expect(shipSpeed).toContain('图标大小 = 航速')
    const shipCountry = renderToStaticMarkup(<Legend mode="ship" shipColorBy="country" />)
    expect(shipCountry).toContain('图标大小 = 船型')

    const satLegend = renderToStaticMarkup(<Legend mode="satellite" />)
    expect(satLegend).toContain('颜色/大小按星座分组')
    expect(satLegend).toContain('空间站最大')
    expect(satLegend).toContain('星链最小')

    const quakeDepth = renderToStaticMarkup(<Legend mode="quake" colorBy="depth" heatmap={false} />)
    expect(quakeDepth).toContain('震源深度')
    expect(quakeDepth).toContain('白色外圈 = 震源深度 ≥70 km')
  })
})

// ── A-35 错误边界 fallback 不泄漏内部路径 ──────────────────────────────
describe('A-35 ErrorFallback 生产 / 开发详情', () => {
  const secret = '/srv/app/src/App.jsx:42'
  const error = Object.assign(new Error('boom'), { stack: `Error: boom\n    at App (${secret})` })

  it('默认（生产）只显示中文说明、role=alert 与刷新按钮，不渲染 stack/路径', () => {
    const html = renderToStaticMarkup(<ErrorFallback error={error} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('aria-labelledby="gp-error-title"')
    expect(html).toContain(COPY.common.errorBoundary.title)
    expect(html).toContain(COPY.common.errorBoundary.detail)
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>刷新页面<\/button>/)
    expect(html).not.toContain('gp-error-details')
    expect(html).not.toContain(secret)
    expect(html).not.toContain('<pre')
    expect(html).not.toContain('boom')
  })

  it('showDetails=true（开发模式）才展示 details/pre 与 stack', () => {
    const html = renderToStaticMarkup(<ErrorFallback error={error} showDetails />)
    expect(html).toContain('gp-error-details')
    expect(html).toContain('<summary>开发模式错误详情</summary>')
    expect(html).toContain('<pre>')
    expect(html).toContain(secret)
  })

  it('渲染入口仅在浏览器有 #root 时挂载，ErrorBoundary 的详情开关绑定 import.meta.env.DEV', () => {
    const src = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8')
    expect(src).toMatch(/const rootEl = typeof document !== 'undefined' \? document\.getElementById\('root'\) : null/)
    expect(src).toMatch(/if \(rootEl\) \{\s*createRoot\(rootEl\)/)
    expect(src).toMatch(/showDetails=\{Boolean\(import\.meta\.env\.DEV\)\}/)
    expect(src).toMatch(/static getDerivedStateFromError\(error\) \{ return \{ error \} \}/)
    expect(src).not.toMatch(/<pre>\{String\(error\.stack \|\| error\)\}/)
  })
})
