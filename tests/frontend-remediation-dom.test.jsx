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
import { GlobeErrorBoundary } from '../src/components/SatelliteGlobeLazy.jsx'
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

const textOfHtml = (s) => s
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim()

// 去掉 aria-hidden 装饰元素后的可访问文本
const stripAriaHidden = (s) =>
  s.replace(/<span[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, '')

const EMOJI = /\p{Extended_Pictographic}/u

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

// ── RED-03 / R2-02 错误 + 空态不得同时出现（StateBlock 是唯一错误出口）──
describe('RED-03 错误无数据不渲染空态（SSR）', () => {
  it('QuakePanel：错误且无数据时只有 role=alert，不出现「暂无地震数据」/noMatch', () => {
    const html = renderQuake({ quakes: [], total: 0, error: new Error('USGS 503') })
    expect(html).toContain('role="alert"')
    expect(html).toContain('请求失败：服务暂时不可用（HTTP 503）')
    expect(html).toContain('USGS · 加载失败')
    expect(html).not.toContain(COPY.quake.empty.list)
    expect(html).not.toContain(COPY.quake.empty.noMatch)
  })

  it('QuakePanel：有旧数据但筛选为空（error 同时存在）仍显示 noMatch', () => {
    const html = renderQuake({
      quakes: [], total: 12, error: new Error('USGS 503'),
      params: { range: 'day', minMag: 4, colorBy: 'mag', heatmap: false },
    })
    expect(html).toContain(COPY.quake.empty.noMatch)
    expect(html).not.toContain(COPY.quake.empty.list)
    expect(html).toContain('role="alert"')
    expect(html).toContain('USGS · 非实时')
  })

  it('FlightPanel：错误且无数据时不出现「当前区域暂无航班数据」', () => {
    const html = renderFlight({ flights: [], updatedAt: null, error: new Error('HTTP 502') })
    expect(html).toContain('role="alert"')
    expect(html).toContain('请求失败：服务暂时不可用（HTTP 502）')
    expect(html).not.toContain(COPY.flight.empty.list)
    expect(html).not.toContain(COPY.flight.empty.noMatch)
    expect(html).toContain('adsb.lol · 加载失败')
  })

  it('ShipPanel：错误且无船舶时（含 connecting 模式）不出现「暂无船舶数据」', () => {
    for (const mode of ['live', 'connecting']) {
      const html = renderShip({ ships: [], mode, error: 'AIS 代理连接失败' })
      expect(html, mode).toContain('role="alert"')
      expect(html, mode).toContain('请求失败：AIS 代理连接失败')
      expect(html, mode).not.toContain(COPY.ship.empty.list)
      expect(html, mode).not.toContain(COPY.ship.empty.noMatch)
      expect(html, mode).toContain('aisstream · 加载失败')
    }
  })

  it('ShipPanel：有旧船但筛选为空时仍显示 noMatch', () => {
    const html = renderShip({
      ships: [ship], visibleTypes: { container: false }, error: 'AIS 代理连接失败',
    })
    expect(html).toContain(COPY.ship.empty.noMatch)
    expect(html).not.toContain(COPY.ship.empty.list)
    expect(html).toContain('role="alert"')
  })
})

// ── RED-02 Retry-After 消费与历史快照失败不静默（SSR）──────────────────
describe('RED-02 Retry-After 与 SATCAT 失败可见（SSR）', () => {
  it('TyphoonPanel：history 后台刷新失败显示本地化原因 + 等待，原因只出现一次且不裸露英文头名', () => {
    const html = renderTyphoon({ source: 'history', error: new Error('HTTP 503'), retryAfterS: 1800 })
    expect(html).toContain('历史快照')
    expect(html).toContain('不是实时')
    expect(html).toContain('服务暂时不可用（HTTP 503）')
    expect(html).toContain('上游要求等待约 30 分钟后再试')
    expect(html.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(html).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('TyphoonPanel：history + noActive（当年已核实无活跃台风）显示当前无活跃台风；失败仍保留原因与等待', () => {
    const noActive = renderTyphoon({ source: 'history', noActive: true })
    expect(noActive).toContain('已停编')
    expect(noActive).toContain('当前无活跃台风')
    expect(noActive).toContain('当前没有活跃台风')
    expect(noActive).toContain('以下为最近已停编的台风记录')
    expect(noActive).toContain('不是实时数据')
    expect(noActive).not.toContain('当前展示的是历史记录，不是实时数据。')

    const failed = renderTyphoon({
      source: 'history', noActive: true, error: new Error('HTTP 503'), retryAfterS: 1800,
    })
    expect(failed).toContain('当前没有活跃台风')
    expect(failed).toContain('刷新失败：服务暂时不可用（HTTP 503）')
    expect(failed).toContain('上游要求等待约 30 分钟后再试')
    expect(failed.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(failed).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('TyphoonPanel：history 未核实当年（noActive 缺省/false）不误报当前无活跃台风', () => {
    for (const props of [{ source: 'history' }, { source: 'history', noActive: false }]) {
      const html = renderTyphoon(props)
      expect(html).toContain('历史快照')
      expect(html).toContain('当前展示的是历史记录，不是实时数据。')
      expect(html).not.toContain('当前无活跃台风')
      expect(html).not.toContain('当前没有活跃台风')
    }
  })

  it('TyphoonPanel：ERROR / STALE_ERROR 的等待说明可见且原因不重复', () => {
    const failed = renderTyphoon({
      typhoons: [], typhoon: null, error: new Error('HTTP 503'), retryAfterS: 45,
    })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('请求失败：服务暂时不可用（HTTP 503）')
    expect(failed).toContain('上游要求等待约 45 秒后再试')
    expect(failed.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)

    const stale = renderTyphoon({ error: new Error('HTTP 503'), retryAfterS: 1800, updatedAt: NOW - 3600e3 })
    expect(stale).toContain('role="alert"')
    expect(stale).toContain('刷新失败：服务暂时不可用（HTTP 503）')
    expect(stale).toContain('不是实时数据')
    expect(stale).toContain('上游要求等待约 30 分钟后再试')
    expect(stale.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
  })

  it('TyphoonPanel：首次失败降级演示数据时仍显示等待说明与本地化原因', () => {
    const html = renderTyphoon({
      source: 'sample', error: new Error('HTTP 503'), retryAfterS: 1800,
    })
    expect(html).toContain('演示数据')
    expect(html).toContain('服务暂时不可用（HTTP 503）')
    expect(html).toContain('上游要求等待约 30 分钟后再试')
    expect(html.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(html).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('SatellitePanel：选中卫星无档案且 satcat 失败时显示原因与可读等待，不静默', () => {
    const html = renderSat({
      selected: sat, satinfo: null, satcatError: 'HTTP 503', satcatRetryAfterS: 1800,
    })
    expect(html).toContain('卫星档案加载失败')
    expect(html).toContain('服务暂时不可用（HTTP 503）')
    expect(html).toContain('上游要求等待约 30 分钟后再试')
    expect(html.split('服务暂时不可用（HTTP 503）').length - 1).toBe(1)
    expect(html).not.toMatch(/Retry-After|X-Cache/i)
  })

  it('SatellitePanel：档案已有数据时不显示失败提示（成功清空错误）', () => {
    const satinfo = new Map([[sat.norad, { owner: 'NASA', launch: '1998-11-20' }]])
    const html = renderSat({
      selected: sat, satinfo, satcatError: 'HTTP 503', satcatRetryAfterS: 1800,
    })
    expect(html).not.toContain('卫星档案加载失败')
    expect(html).toContain('NASA')
  })
})

// ── F-02 / A-40 装饰 emoji 不进入 h3 / 按钮可访问名称（SSR）────────────
describe('F-02 装饰 emoji 移出可访问名称（SSR）', () => {
  const satinfo = new Map([[sat.norad, { owner: 'NASA' }]])

  it('各面板所有 h3 的可访问文本不含装饰 emoji', () => {
    const cases = [
      ['typhoon', renderTyphoon()],
      ['satellite', renderSat({ selected: sat, satinfo })],
      ['ship', renderShip({ mode: 'demo' })],
      ['quake', renderQuake()],
      ['flight', renderFlight()],
    ]
    for (const [name, html] of cases) {
      const h3s = [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)]
      expect(h3s.length, `${name} h3`).toBeGreaterThan(0)
      for (const [, inner] of h3s) {
        const accessible = textOfHtml(stripAriaHidden(inner))
        expect(accessible, `${name} h3: ${accessible}`).not.toMatch(EMOJI)
      }
    }
    // 具体查找目标：台风四个 h3、卫星时间/档案、船舶模拟速度
    const ty = renderTyphoon()
    const satHtml = renderSat({ selected: sat, satinfo })
    const shipHtml = renderShip({ mode: 'demo' })
    for (const [html, titles] of [
      [ty, ['路径回放', '预报机构对比', '城市波及倒计时', '应急指南']],
      [satHtml, ['时间控制', '档案（SATCAT）']],
      [shipHtml, ['模拟速度']],
    ]) {
      const text = [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)]
        .map((m) => textOfHtml(stripAriaHidden(m[1]))).join('|')
      for (const title of titles) expect(text).toContain(title)
    }
  })

  it('各面板按钮的可访问名称（aria-label 或去装饰后的文本）不含 emoji', () => {
    const satinfo = new Map([[sat.norad, { owner: 'NASA' }]])
    const cases = [
      ['typhoon', renderTyphoon()],
      ['satellite', renderSat({ selected: sat, satinfo })],
      ['ship', renderShip({ mode: 'demo' })],
      ['quake', renderQuake({ selected: { ...quake, tsunami: true } })],
      ['flight', renderFlight({ flights: [{ ...flight, emergency: 'general' }], selected: flight.hex })],
    ]
    for (const [name, html] of cases) {
      const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
      expect(buttons.length, `${name} buttons`).toBeGreaterThan(0)
      for (const [, attrs, inner] of buttons) {
        const aria = attrs.match(/\baria-label="([^"]*)"/)
        const accessible = aria ? aria[1] : textOfHtml(stripAriaHidden(inner))
        expect(accessible, `${name} button: ${accessible}`).not.toMatch(EMOJI)
      }
    }
  })

  it('ToggleChip 热力图 / 覆盖圈传纯中文 label，emoji 包在 aria-hidden', () => {
    const quakeHtml = renderQuake()
    const heat = [...quakeHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
      .find((m) => /aria-label="热力图"/.test(m[1]))
    expect(heat, '热力图 ToggleChip').toBeTruthy()
    expect(heat[1]).toContain('aria-pressed=')
    expect(heat[2]).toMatch(/<span[^>]*aria-hidden="true"[^>]*>🔥<\/span>/)
    expect(textOfHtml(stripAriaHidden(heat[2]))).toBe('热力图')

    const satHtml = renderSat({ selected: sat, satinfo })
    const footprint = [...satHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
      .find((m) => /aria-label="选中显示覆盖圈"/.test(m[1]))
    expect(footprint, '覆盖圈 ToggleChip').toBeTruthy()
    expect(footprint[2]).toMatch(/<span[^>]*aria-hidden="true"[^>]*>🔵<\/span>/)
    expect(textOfHtml(stripAriaHidden(footprint[2]))).toBe('选中显示覆盖圈')
  })

  it('QuakePanel / FlightPanel 的 ⚠️ 提示符号 aria-hidden，不进入可访问文本', () => {
    const quakeHtml = renderQuake({ selected: { ...quake, tsunami: true } })
    expect(quakeHtml).toMatch(/<span aria-hidden="true">⚠️<\/span> 位于海啸预警区/)
    const quakeText = textOfHtml(stripAriaHidden(quakeHtml))
    expect(quakeText).toContain('位于海啸预警区')
    expect(quakeText).not.toContain('⚠️')

    const flightHtml = renderFlight({
      flights: [{ ...flight, emergency: 'general' }], selected: flight.hex,
    })
    expect(flightHtml).toMatch(/<span aria-hidden="true">⚠️<\/span> 紧急状态/)
    const flightText = textOfHtml(stripAriaHidden(flightHtml))
    expect(flightText).toContain('紧急状态')
    expect(flightText).not.toContain('⚠️')
  })

  it('SatelliteGlobeLazy 失败提示为纯文字（globeLoadFailed 已去掉装饰 emoji）', () => {
    expect(COPY.common.globeLoadFailed).not.toMatch(EMOJI)
    const boundary = new GlobeErrorBoundary({})
    boundary.state = { error: new Error('chunk load failed') }
    const html = renderToStaticMarkup(boundary.render())
    expect(html).toContain('卫星地球加载失败')
    expect(html).not.toContain('🛰')
  })
})

// ── F-03 / R2-08 船舶来源只在徽标、footer 诚实（SSR）──────────────────
describe('F-03 船舶来源与空态/连接中/实时三态（SSR）', () => {
  const LIVE = statusCopy(STATUS.READY, { module: 'ship', updatedAt: NOW, now: NOW })

  it('实时：来源只在徽标出现一次，无 PanelFrame 来源行，footer 不提 aisstream / 实时流', () => {
    const html = renderShip({
      mode: 'live', ships: [ship], source: COPY.ship.sourceNote.live, status: LIVE,
    })
    expect(html).toContain('aisstream · 实时')
    expect(html).not.toContain(COPY.ship.sourceNote.live)
    expect(html).not.toContain('aisstream.io')
    expect(html).not.toContain('实时流')
    expect(html).not.toMatch(/<span class="gp-source[^"]*"/)
    expect(html).toContain('船舶数据经 Worker 单例代理转发（Key 存服务端）')
    expect(html).toContain('国籍按 MMSI MID 识别')
  })

  it('空态：徽标为 aisstream · 暂无数据，页面不出现“实时”措辞或 aisstream.io 来源说明', () => {
    const status = statusCopy(STATUS.EMPTY, { module: 'ship', now: NOW })
    const html = renderShip({
      mode: 'live', ships: [], source: COPY.ship.sourceNote.live, status,
    })
    expect(html).toContain('aisstream · 暂无数据')
    expect(html).toContain(COPY.ship.empty.list)
    expect(html).not.toContain('实时')
    expect(html).not.toContain('aisstream.io')
    expect(html).not.toContain('实时流')
  })

  it('连接中：徽标为 aisstream · 连接中…，不出现演示数据', () => {
    const status = statusCopy(STATUS.LOADING, { module: 'ship', now: NOW })
    const html = renderShip({
      mode: 'connecting', ships: [], source: COPY.ship.sourceNote.connecting, status,
    })
    expect(html).toContain('aisstream · 连接中…')
    expect(html).not.toContain('演示数据')
    expect(html).not.toContain(COPY.ship.sourceNote.demo)
    expect(html).not.toContain('aisstream.io')
  })

  it('加载失败：徽标 aisstream · 加载失败，不出现 aisstream.io 实时（经 Worker）或实时流', () => {
    const html = renderShip({
      mode: 'live', ships: [], error: 'AIS 代理连接失败', source: COPY.ship.sourceNote.live,
    })
    expect(html).toContain('aisstream · 加载失败')
    expect(html).not.toContain(COPY.ship.sourceNote.live)
    expect(html).not.toContain('aisstream.io')
    expect(html).not.toContain('实时流')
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
