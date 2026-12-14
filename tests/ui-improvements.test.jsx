// R2 UI 完善改造的独立回归测试（SSR 契约层）。
//
// 覆盖规范「验证要求」1–6、11–12 中可在 node/SSR 环境验证的部分：
//   · 徽标只由 status.code 派生（旧字段看起来「一切正常」时也不能冒充实时）
//   · 单一错误出口：同一句本地化错误只出现一次，绝不再现英文原文
//   · 地震筛选口径（原始总数 / noMatch / 统计标签 / 加载占位）
//   · 船舶国籍统计、已选但跌出 top8 的国籍、清除全部筛选、加载占位
//   · 图例随 quake heatmap 与 shipColorBy 变化
//   · PanelFrame 来源行去重、tab / 面板标题的图标无障碍、顶栏紧凑状态
//   · 卫星状态详情折叠与 notice 去重、SatelliteGlobe canvas 语义
//
// 交互行为（真实点击 / 焦点 / 滚动）在无 jsdom 的环境里由
// tests/ui-improvements-guards.test.js 用有上下文的源码守卫补充。
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import App from '../src/App.jsx'
import QuakePanel from '../src/components/QuakePanel.jsx'
import FlightPanel from '../src/components/FlightPanel.jsx'
import ShipPanel from '../src/components/ShipPanel.jsx'
import TyphoonPanel from '../src/components/TyphoonPanel.jsx'
import SatellitePanel from '../src/components/SatellitePanel.jsx'
import Legend from '../src/components/Legend.jsx'
import PanelFrame from '../src/components/ui/PanelFrame.jsx'
import SatelliteGlobe from '../src/components/SatelliteGlobe.jsx'
import HelpPanel from '../src/content/HelpPanel.jsx'
import { COPY, BADGE_STATES, errorReason } from '../src/copy.js'
import { MODULE_IDS } from '../src/content/index.js'
import { SHIP_TYPE_LABELS } from '../src/data/shipData.js'
import { statusCopy, STATUS, tleStatusCopy } from '../src/utils/interaction.js'

const NOW = 1_700_000_000_000
const noop = () => {}

// ── 通用 HTML 解析（只做本文件需要的轻量提取） ─────────────────────────────
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}

const tagsOf = (html, name) =>
  [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0])

const textOfHtml = (s) => s
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim()

// 去掉 aria-hidden 装饰元素后的可见/可访问文本
const stripAriaHidden = (s) =>
  s.replace(/<span[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, '')

const buttonsOf = (html) =>
  [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1],
    tag: `<button${m[1]}>`,
    text: textOfHtml(m[2]),
  }))

const statValues = (html) =>
  [...html.matchAll(/<div class="stat-value[^"]*">([\s\S]*?)<\/div>/g)].map((m) => textOfHtml(m[1]))

const sectionOf = (html) =>
  tagsOf(html, 'section').find((t) => attr(t, 'data-mode'))

const badgeOf = (html) => {
  const m = html.match(/<span class="(badge[^"]*)"[^>]*>([\s\S]*?)<\/span>/)
  return m ? { className: m[1], text: textOfHtml(m[2]) } : null
}
const wordOf = (badgeText) => (badgeText.includes(' · ') ? badgeText.split(' · ').pop() : badgeText)

const countOf = (haystack, needle) => haystack.split(needle).length - 1

const expectNotLive = (html, label) => {
  const badge = badgeOf(html)
  expect(badge, label).toBeTruthy()
  const word = wordOf(badge.text)
  expect(word, `${label}: 徽标状态词`).not.toBe('实时')
  expect(badge.text, `${label}: 不得出现「实时数据」`).not.toContain('实时数据')
  expect(badge.className.split(/\s+/), `${label}: badgeClass 不得含 live`).not.toContain('live')
  const section = sectionOf(html)
  expect(section, label).toBeTruthy()
  expect(attr(section, 'data-tone'), `${label}: data-tone 不得为 live`).not.toBe('live')
  return { badge, word }
}

const expectLive = (html, mode, label) => {
  const badge = badgeOf(html)
  expect(badge, label).toBeTruthy()
  expect(wordOf(badge.text), `${label}: 状态词`).toBe(COPY[mode].badge.live)
  expect(badge.className.split(/\s+/), `${label}: badgeClass`).toContain('live')
  expect(attr(sectionOf(html), 'data-tone'), `${label}: data-tone`).toBe('live')
}

// ── 五个面板的夹具 ─────────────────────────────────────────────────────────
const quake = { id: 'q1', mag: 5.2, place: '台湾花莲', depth: 10, time: NOW, coord: [121, 24], url: 'https://example.com', tsunami: false }
const flight = {
  hex: 'abc123', callsign: 'CA123', reg: 'B-1234', type: 'A320', coord: [116, 40],
  onGround: false, altM: 9000, speedKmh: 800, track: 90, vrateMs: 1, squawk: '1200',
  emergency: null, distKm: 12, time: NOW,
}
const ship = {
  id: '1', mmsi: 353136000, imo: 9811000, name: 'EVER GIVEN', type: 'container', country: '巴拿马',
  speedKnots: 12, bearing: 90, dest: '新加坡', coord: [103, 1], dwt: 199629, length: 399,
}
const typhoon = {
  id: '202631', name: '梅花', enname: 'Muifa', no: '31', active: true,
  track: [
    { time: NOW - 6 * 3600e3, coord: [130, 18], wind: 30, pressure: 975, power: 10, moveSpeed: 20, moveDir: '西北', cat: 'STS' },
    { time: NOW, coord: [128, 20], wind: 45, pressure: 950, power: 14, moveSpeed: 22, moveDir: '西北', cat: 'STY' },
  ],
  forecasts: { CMA: [{ time: NOW + 3600e3, coord: [126, 22], wind: 40, cat: 'TY', agency: 'CMA' }] },
}
const sat = { id: '25544', norad: '25544', name: 'ISS', group: 'stations', lon: 100, lat: 20, alt: 420000 }

const QUAKE_PARAMS = { range: 'day', minMag: 0, colorBy: 'mag', heatmap: false }
const base = { now: NOW, open: true, onToggle: noop, onRetry: noop, onClear: noop }

const renderQuake = (over = {}) => renderToStaticMarkup(
  <QuakePanel
    quakes={[quake]} total={1} params={QUAKE_PARAMS} setParams={noop}
    selected={null} onSelect={noop} loading={false} error={null} updatedAt={NOW} {...base} {...over}
  />
)
const renderFlight = (over = {}) => renderToStaticMarkup(
  <FlightPanel
    flights={[flight]} selected={null} onSelect={noop} flightInfo={null}
    loading={false} error={null} updatedAt={NOW} source="adsb.lol" {...base} {...over}
  />
)
const renderShip = (over = {}) => renderToStaticMarkup(
  <ShipPanel
    ships={[ship]} selected={null} onSelect={noop} mode="live" error={null} source={COPY.ship.sourceNote.live}
    colorBy="type" setColorBy={noop} visibleTypes={{}} setVisibleTypes={noop}
    visibleCountries={new Set()} setVisibleCountries={noop}
    simSpeed={60} setSimSpeed={noop} resetSim={noop} simTimeRef={{ current: null }}
    updatedAt={NOW} {...base} {...over}
  />
)
const renderTyphoon = (over = {}) => renderToStaticMarkup(
  <TyphoonPanel
    typhoons={[typhoon]} activeId={typhoon.id} setActiveId={noop} typhoon={typhoon}
    timeIdx={1} setTimeIdx={noop} playing={false} setPlaying={noop} speed={2} setSpeed={noop}
    agencies={{}} setAgencies={noop} source="live" error={null} updatedAt={NOW} {...base} {...over}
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

const PANELS = [
  ['quake', renderQuake],
  ['flight', renderFlight],
  ['typhoon', renderTyphoon],
  ['ship', renderShip],
]

// status.code → 各面板的期望徽标词（来自 copy.js 的闭集）
const statusFor = (mode, code, over = {}) => statusCopy(code, {
  module: mode, updatedAt: NOW, now: NOW,
  error: code === STATUS.ERROR || code === STATUS.STALE_ERROR ? '网络连接失败' : null,
  ...over,
})

// ── R2-01 状态徽标诚实性 ───────────────────────────────────────────────────
describe('R2-01 徽标由 status.code 派生', () => {
  it.each(PANELS)('%s: stale-error（有旧数据）不得出现「实时」', (mode, render) => {
    const html = render({ status: statusFor(mode, STATUS.STALE_ERROR) })
    const { word } = expectNotLive(html, `${mode} stale-error`)
    expect(word).toBe('非实时')
  })

  it.each(PANELS)('%s: stale-delay 不得出现「实时」', (mode, render) => {
    const html = render({
      status: statusFor(mode, STATUS.STALE_DELAY, { updatedAt: NOW - 8 * 60e3 }),
    })
    const { word } = expectNotLive(html, `${mode} stale-delay`)
    expect(word).toBe('非实时')
  })

  it.each(PANELS)('%s: empty → 「暂无数据」，且不得是 live', (mode, render) => {
    const html = render({
      status: statusFor(mode, STATUS.EMPTY),
      ...(mode === 'quake' ? { quakes: [], total: 0 } : {}),
      ...(mode === 'flight' ? { flights: [], updatedAt: NOW } : {}),
      ...(mode === 'ship' ? { ships: [] } : {}),
      ...(mode === 'typhoon' ? { typhoons: [], typhoon: null } : {}),
    })
    const { word } = expectNotLive(html, `${mode} empty`)
    expect(word).toBe('暂无数据')
    expect(COPY[mode].badge.empty).toBe('暂无数据')
  })

  it.each(PANELS)('%s: 加载中徽标不冒充实时', (mode, render) => {
    const emptyData = mode === 'quake' ? { quakes: [], total: 0 }
      : mode === 'flight' ? { flights: [] }
        : mode === 'ship' ? { ships: [], mode: 'connecting' }
          : { typhoons: [], typhoon: null }
    const html = render({ status: statusFor(mode, STATUS.LOADING), ...emptyData })
    const { word } = expectNotLive(html, `${mode} loading`)
    expect(word).toBe(mode === 'ship' ? COPY.ship.badge.connecting : COPY[mode].badge.loading)
  })

  it.each(PANELS)('%s: 无数据的 error → 「加载失败」', (mode, render) => {
    const emptyData = mode === 'quake' ? { quakes: [], total: 0 }
      : mode === 'flight' ? { flights: [] }
        : mode === 'ship' ? { ships: [] }
          : { typhoons: [], typhoon: null }
    const html = render({ status: statusFor(mode, STATUS.ERROR), error: new Error('Failed to fetch'), ...emptyData })
    const { word } = expectNotLive(html, `${mode} error`)
    expect(word).toBe('加载失败')
  })

  it.each(PANELS)('%s: ready / refreshing 是唯一允许「实时」的状态', (mode, render) => {
    const ready = render({ status: statusFor(mode, STATUS.READY) })
    const live = badgeOf(ready)
    expect(wordOf(live.text)).toBe(COPY[mode].badge.live)
    if (COPY[mode].source) expect(live.text).toContain(' · ')
    expectLive(ready, mode, `${mode} ready`)
    const refreshing = render({ status: statusFor(mode, STATUS.REFRESHING) })
    expectLive(refreshing, mode, `${mode} refreshing`)
  })

  it('台风：history 仍是「已停编」，sample 仍是「演示数据」', () => {
    const history = renderTyphoon({ source: 'history', status: statusFor('typhoon', STATUS.SNAPSHOT) })
    expect(expectNotLive(history, 'typhoon history').word).toBe(COPY.typhoon.badge.history)
    const sample = renderTyphoon({
      source: 'sample', error: new Error('Failed to fetch'),
      status: statusFor('typhoon', STATUS.DEGRADED, { error: '网络连接失败' }),
    })
    expect(expectNotLive(sample, 'typhoon sample').word).toBe(COPY.typhoon.badge.demo)
  })

  it('船舶：demo 仍「演示数据」，connecting 仍是「连接中…」', () => {
    const demo = renderShip({
      mode: 'demo', source: COPY.ship.sourceNote.demo,
      status: statusFor('ship', STATUS.DEGRADED, { error: '连续多次重连失败' }),
    })
    expect(expectNotLive(demo, 'ship demo').word).toBe(COPY.ship.badge.demo)
    const connecting = renderShip({ ships: [], mode: 'connecting', source: COPY.ship.sourceNote.connecting })
    const html = renderShip({
      ships: [], mode: 'connecting', source: COPY.ship.sourceNote.connecting,
      status: statusFor('ship', STATUS.LOADING),
    })
    expect(expectNotLive(html, 'ship connecting').word).toBe(COPY.ship.badge.connecting)
    expect(connecting).toContain(COPY.ship.loading)
  })

  it('卫星：empty → CelesTrak · 暂无数据', () => {
    const status = tleStatusCopy({ count: 0, now: NOW })
    const html = renderSat({ satellites: [], status })
    const { word } = expectNotLive(html, 'satellite empty')
    expect(word).toBe('暂无数据')
    expect(COPY.satellite.badge.empty).toBe('暂无数据')
  })

  it('"暂无数据" 进入 BADGE_STATES 闭集', () => {
    expect(BADGE_STATES).toContain('暂无数据')
    for (const mode of MODULE_IDS) expect(COPY[mode].badge.empty, mode).toBe('暂无数据')
  })
})

// ── R2-02 单一错误出口 + 本地化 ─────────────────────────────────────────────
describe('R2-02 同一错误句子只出现一次', () => {
  const assertSingleLocalized = (html, needle, code) => {
    expect(countOf(html, needle), `「${needle}」出现次数`).toBe(1)
    expect(html).not.toContain('Failed to fetch')
    expect(html).toContain(`data-status="${code}"`)
    expect(html).toMatch(/<button[^>]*>重试<\/button>/)
  }

  it.each([
    ['quake', renderQuake],
    ['flight', renderFlight],
    ['typhoon', renderTyphoon],
  ])('%s：stale-error 的本地化原因只出现一次', (mode, render) => {
    const html = render({
      error: new Error('Failed to fetch'),
      status: statusFor(mode, STATUS.STALE_ERROR),
    })
    assertSingleLocalized(html, '网络连接失败', 'stale-error')
  })

  it.each([
    ['quake', renderQuake],
    ['flight', renderFlight],
    ['typhoon', renderTyphoon],
  ])('%s：无数据的 error 只出现一次本地化原因', (mode, render) => {
    const emptyData = mode === 'quake' ? { quakes: [], total: 0 }
      : mode === 'flight' ? { flights: [] }
        : { typhoons: [], typhoon: null }
    const html = render({
      error: new Error('Failed to fetch'),
      status: statusFor(mode, STATUS.ERROR),
      ...emptyData,
    })
    assertSingleLocalized(html, '网络连接失败', 'error')
    expect(html).toContain('role="alert"')
  })

  it('船舶：重连句子只出现一次，且不出现重复包裹', () => {
    const sentence = COPY.ship.error.reconnecting({ seconds: 3, attempt: 2, noData: true })
    const html = renderShip({
      error: sentence,
      status: statusFor('ship', STATUS.STALE_ERROR, { error: sentence }),
    })
    expect(countOf(html, sentence), '重连句子出现次数').toBe(1)
    expect(html).not.toMatch(/AIS 实时流连接中断：AIS 实时流连接中断/)
    expect(html).toMatch(/<button[^>]*>重试<\/button>/)
  })

  it('船舶：演示降级句子只出现一次，且不重复包裹「AIS 实时流不可用」', () => {
    const sentence = COPY.ship.degraded.demo(COPY.ship.degraded.reasons.retries)
    const html = renderShip({
      mode: 'demo', error: sentence, source: COPY.ship.sourceNote.demo,
      status: statusFor('ship', STATUS.DEGRADED, { error: sentence }),
    })
    expect(countOf(html, sentence), '降级句子出现次数').toBe(1)
    expect(html).not.toMatch(/AIS 实时流不可用：AIS 实时流不可用/)
  })

  it('台风：演示降级的本地化原因只出现一次', () => {
    const html = renderTyphoon({
      source: 'sample',
      error: new Error('Failed to fetch'),
      status: statusFor('typhoon', STATUS.DEGRADED, { error: errorReason(new Error('Failed to fetch')) }),
    })
    expect(countOf(html, '网络连接失败'), '降级原因出现次数').toBe(1)
    expect(html).not.toContain('Failed to fetch')
  })

  it('卫星：stale-error 的本地化原因只出现一次', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
      tleStatus: 'stale', stale: true, tleSource: 'local', error: '网络连接失败',
    })
    const html = renderSat({ error: new Error('Failed to fetch'), status })
    expect(countOf(html, '网络连接失败'), '卫星错误出现次数').toBe(1)
    expect(html).not.toContain('Failed to fetch')
    expect(html).toMatch(/<button[^>]*>重试<\/button>/)
  })
})

describe('R2-02 卫星无 status 兜底与刷新失败原因不重复/不裸露', () => {
  it('无 status 且 error 时，本地化错误原因在 StateBlock 只出现一次', () => {
    const stale = renderSat({ error: 'tle-unavailable' })
    expect(countOf(stale, '本地快照与实时代理均不可用'), '兜底错误原因出现次数').toBe(1)
    expect(stale).toContain('卫星星历（TLE）刷新失败：本地快照与实时代理均不可用')
    const empty = renderSat({ satellites: [], updatedAt: null, error: 'tle-unavailable' })
    expect(countOf(empty, '本地快照与实时代理均不可用'), '无数据错误原因出现次数').toBe(1)
    expect(empty).toContain('卫星星历（TLE）加载失败：本地快照与实时代理均不可用')
    expect(empty).toContain('CelesTrak · 加载失败')
  })

  it('后台刷新失败为稳定原因码时显示中文原因，不裸露英文码且只出现一次', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
      tleStatus: 'stale', stale: true, tleSource: 'local',
      sourceNotes: ['worker-upstream-timeout'], refreshError: 'worker-upstream-timeout',
    })
    const html = renderSat({ status, tleAge: 30 * 3600e3 })
    expect(html).not.toContain('worker-upstream-timeout')
    expect(status.headline).toContain('后台更新失败')
    expect(countOf(html, '上游请求超时'), '刷新失败中文原因出现次数').toBe(1)
    // 即使 sourceNotes 没有该码，也只在详情里补一条中文原因
    const only = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW - 30 * 3600e3, tleAge: 30 * 3600e3,
      tleStatus: 'stale', stale: true, refreshError: 'worker-upstream-timeout',
    })
    expect(only.lines.join('；')).toContain('上游请求超时')
    expect(only.headline).not.toContain('worker-upstream-timeout')
    expect(only.lines.filter((l) => l.includes('上游请求超时'))).toHaveLength(1)
  })
})

// ── R2-02 PanelFrame 来源行去重 ─────────────────────────────────────────────
describe('R2-02 PanelFrame 来源行去重', () => {
  const renderFrame = (over = {}) => renderToStaticMarkup(
    <PanelFrame mode="quake" title="地震监测" open onToggle={noop} {...over}>
      <p>内容</p>
    </PanelFrame>
  )
  const sourceSpans = (html) =>
    [...html.matchAll(/<span class="gp-source[^"]*"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => textOfHtml(m[1]))

  const READY = { code: 'ready', tone: 'live', badgeTone: 'live', badge: 'USGS · 实时', badgeClass: 'badge live' }

  it('status.badge 已含来源时不渲染第二行相同来源', () => {
    const html = renderFrame({ status: READY, source: 'USGS' })
    expect(html).toContain('USGS · 实时')
    expect(sourceSpans(html)).toEqual([])
    expect(countOf(html, 'USGS')).toBe(1)
  })

  it('badge 与 source 不匹配时照旧渲染独立来源行', () => {
    const html = renderFrame({ status: READY, source: 'ADS-B' })
    expect(sourceSpans(html)).toEqual(['ADS-B'])
  })

  it('没有 badge 时仍然渲染来源行', () => {
    const html = renderFrame({ status: { code: 'ready', tone: 'live', headline: '更新于' }, source: 'USGS' })
    expect(sourceSpans(html)).toEqual(['USGS'])
  })

  it('地震 / 航班面板不再同时出现「来源」与「来源 · 状态」', () => {
    const quakeHtml = renderQuake({ status: statusFor('quake', STATUS.READY) })
    expect(badgeOf(quakeHtml).text).toBe('USGS · 实时')
    expect(sourceSpans(quakeHtml)).toEqual([])
    const flightHtml = renderFlight({ status: statusFor('flight', STATUS.READY) })
    expect(badgeOf(flightHtml).text).toBe('adsb.lol · 实时')
    expect(sourceSpans(flightHtml)).toEqual([])
  })
})

// ── R2-03 地震筛选口径与空态 ───────────────────────────────────────────────
describe('R2-03 地震筛选口径', () => {
  const filteredParams = { ...QUAKE_PARAMS, minMag: 4 }

  it('过滤后为空但 total>0：显示 noMatch，计数含原始总数', () => {
    const html = renderQuake({
      quakes: [], total: 12, params: filteredParams,
      status: statusFor('quake', STATUS.READY),
    })
    expect(html).toContain(COPY.quake.empty.noMatch)
    expect(html).not.toContain(COPY.quake.empty.list)
    expect(html).toMatch(/筛选出\s*0\s*条[，,]\s*共\s*12\s*条/)
    expect(wordOf(badgeOf(html).text)).toBe(COPY.quake.badge.live)
    expect(html).not.toContain('暂无数据')
  })

  it('minMag>0 时第一张统计卡标签改为「符合筛选」', () => {
    const html = renderQuake({
      quakes: [quake], total: 12, params: filteredParams,
      status: statusFor('quake', STATUS.READY),
    })
    const firstLabel = html.match(/<div class="stat-value[^"]*">[\s\S]*?<\/div>\s*<div class="stat-label">([^<]*)<\/div>/)
    expect(firstLabel, '第一张统计卡').toBeTruthy()
    expect(firstLabel[1]).toContain('符合筛选')
    expect(html).toMatch(/筛选出\s*1\s*条[，,]\s*共\s*12\s*条/)
  })

  it('加载中且无数据：四张统计卡都是占位符，不显示真实感 0', () => {
    const html = renderQuake({
      quakes: [], total: 0, loading: true,
      status: statusFor('quake', STATUS.LOADING),
    })
    const values = statValues(html)
    expect(values).toHaveLength(4)
    for (const v of values) {
      expect(v, `统计值 ${v}`).not.toMatch(/^0(\s|$)/)
      expect(v, `统计值 ${v}`).toMatch(/^(?:…|—)(?:\s*[^\d]*)?$/)
    }
    expect(values).toContain('…')
  })
})

// ── R2-04 船舶国籍筛选 / 统计 / 加载占位 ───────────────────────────────────
describe('R2-04 船舶国籍筛选与统计', () => {
  // 10 个去重国籍：C0–C7 各 2 艘（top8），C8/C9 各 1 艘（top8 之外）
  const ships = (() => {
    const out = []
    for (let i = 0; i < 10; i++) {
      const n = i < 8 ? 2 : 1
      for (let k = 0; k < n; k++) {
        out.push({ ...ship, id: `C${i}-${k}`, mmsi: 100000 + i * 10 + k, country: `C${i}` })
      }
    }
    return out
  })()
  const countryChips = (html) =>
    buttonsOf(html).filter((b) => /^C\d+（/.test(attr(b.tag, 'aria-label') || ''))

  it('「国籍」统计卡使用全部去重国籍数（不截断到 8）', () => {
    const html = renderShip({ ships, status: statusFor('ship', STATUS.READY) })
    const labelAt = html.indexOf('<div class="stat-label">国籍</div>')
    expect(labelAt, '国籍统计卡标签').toBeGreaterThan(-1)
    const before = html.slice(0, labelAt)
    const values = [...before.matchAll(/<div class="stat-value[^"]*">([\s\S]*?)<\/div>/g)]
    expect(values.length, '国籍卡前的 stat-value').toBeGreaterThan(0)
    expect(Number(textOfHtml(values[values.length - 1][1]))).toBe(10)
  })

  it('top8 + 已选但跌出 top8 的国籍仍在 chips 中，可取消且显示真实艘数', () => {
    const html = renderShip({
      ships,
      visibleCountries: new Set(['C9']),
      status: statusFor('ship', STATUS.READY),
    })
    const chips = countryChips(html)
    const labels = chips.map((c) => attr(c.tag, 'aria-label'))
    for (let i = 0; i < 8; i++) {
      const found = labels.find((l) => l.startsWith(`C${i}（`) && !l.includes('已选'))
      expect(found, `top8 里的 C${i}`).toBeTruthy()
    }
    // C8 未选中且不在 top8 → 不渲染；C9 已选 → 必须渲染，显示真实 1 艘，仍可点击取消
    expect(labels.some((l) => l.startsWith('C8（'))).toBe(false)
    const selected = chips.find((c) => attr(c.tag, 'aria-label').startsWith('C9（'))
    expect(selected, 'C9 chip').toBeTruthy()
    const label = attr(selected.tag, 'aria-label')
    expect(label).toContain('已选')
    expect(label).toContain('1 艘')
    expect(selected.text).toContain('1')
    expect(selected.text).not.toContain('0')
    expect(attr(selected.tag, 'aria-pressed')).toBe('true')
    expect(attr(selected.tag, 'class')).toContain('gp-focusable')
    expect(chips).toHaveLength(9)
    // 非关键词筛选生效时，列表计数同时给出筛选数与原始总数
    const countMatch = html.match(/<span class="section-sub">([\s\S]*?)<\/span>/)
    const countText = textOfHtml(countMatch?.[1] || '')
    expect(countText).toContain('筛选出 1 艘')
    expect(countText).toContain(`共 ${ships.length} 艘`)
  })

  it('已选国家计数为 0 时仍显示 0 并可取消（空结果场景）', () => {
    const html = renderShip({
      ships,
      visibleCountries: new Set(['无船国']),
      status: statusFor('ship', STATUS.READY),
    })
    const chip = buttonsOf(html).find((c) => (attr(c.tag, 'aria-label') || '').startsWith('无船国（'))
    expect(chip, '无船国 chip').toBeTruthy()
    expect(attr(chip.tag, 'aria-label')).toBe('无船国（已选 · 0 艘）')
  })

  it('有筛选时显示可键盘操作的「清除全部筛选」，无筛选时不渲染', () => {
    const filtered = renderShip({
      ships,
      visibleCountries: new Set(['C9']),
      status: statusFor('ship', STATUS.READY),
    })
    const clear = buttonsOf(filtered).find((b) => b.text.includes('清除全部筛选'))
    expect(clear, '清除全部筛选按钮').toBeTruthy()
    expect(attr(clear.tag, 'type')).toBe('button')
    expect(attr(clear.tag, 'class')).toMatch(/gp-focusable/)
    expect(attr(clear.tag, 'class')).toMatch(/gp-btn-reset|gp-btn/)
    expect(attr(clear.tag, 'class')).toMatch(/gp-btn-reset/)

    const byTypes = renderShip({
      ships,
      visibleTypes: { container: false },
      status: statusFor('ship', STATUS.READY),
    })
    expect(buttonsOf(byTypes).some((b) => b.text.includes('清除全部筛选'))).toBe(true)

    const clean = renderShip({ ships, status: statusFor('ship', STATUS.READY) })
    expect(buttonsOf(clean).some((b) => b.text.includes('清除全部筛选'))).toBe(false)
  })

  it('连接中且无船：四张统计卡都是占位符，不显示 0', () => {
    const html = renderShip({
      ships: [], mode: 'connecting', source: COPY.ship.sourceNote.connecting,
      status: statusFor('ship', STATUS.LOADING),
    })
    const values = statValues(html)
    expect(values).toHaveLength(4)
    for (const v of values) {
      expect(v, `统计值 ${v}`).not.toMatch(/^0(\s|$)/)
      expect(v, `统计值 ${v}`).toMatch(/^(?:…|—)(?:\s*[^\d]*)?$/)
    }
  })

  it('航班加载中且无数据：四张统计卡都是占位符，不显示 0', () => {
    const html = renderFlight({
      flights: [], updatedAt: null, loading: true,
      status: statusFor('flight', STATUS.LOADING),
    })
    const values = statValues(html)
    expect(values).toHaveLength(4)
    for (const v of values) {
      expect(v, `统计值 ${v}`).not.toMatch(/^0(\s|$)/)
      expect(v, `统计值 ${v}`).toMatch(/^(?:…|—)(?:\s*[^\d]*)?$/)
    }
  })

  it('船舶来源只在徽标：connecting 徽标为连接中且不出现演示数据，demo 仍是演示数据', () => {
    const connecting = renderShip({
      ships: [], mode: 'connecting', source: COPY.ship.sourceNote.connecting,
      status: statusFor('ship', STATUS.LOADING),
    })
    expect(connecting).toContain('aisstream · 连接中…')
    const connectingFoot = connecting.match(/<footer[^>]*>([\s\S]*?)<\/footer>/)?.[1] || ''
    expect(textOfHtml(connectingFoot)).toBe(COPY.ship.footnote('connecting'))
    expect(connecting).not.toContain('演示数据')
    expect(connecting).not.toContain(COPY.ship.sourceNote.connecting)
    expect(connecting).not.toContain('aisstream.io')
    expect(textOfHtml(connectingFoot)).not.toContain('实时流')
    const demo = renderShip({
      mode: 'demo', source: COPY.ship.sourceNote.demo,
      status: statusFor('ship', STATUS.DEGRADED, { error: '连续多次重连失败' }),
    })
    expect(demo).toContain('演示数据')
    const demoFoot = demo.match(/<footer[^>]*>([\s\S]*?)<\/footer>/)?.[1] || ''
    expect(textOfHtml(demoFoot)).toBe(COPY.ship.footnote('demo'))
  })
})

// ── R2-08 加载/连接中不展示「共 0」 ────────────────────────────────────────
describe('R2-08 加载/连接中不展示「共 0」', () => {
  it.each([
    ['quake', () => renderQuake({ quakes: [], total: 0, loading: true, updatedAt: null, status: statusFor('quake', STATUS.LOADING) }),
      /共\s*0\s*条/],
    ['flight', () => renderFlight({ flights: [], loading: true, updatedAt: null, status: statusFor('flight', STATUS.LOADING) }),
      /共\s*0\s*架/],
    ['ship', () => renderShip({ ships: [], mode: 'connecting', updatedAt: null, status: statusFor('ship', STATUS.LOADING) }),
      /共\s*0\s*艘/],
    ['satellite', () => renderSat({ satellites: [], loading: true, updatedAt: null, status: tleStatusCopy({ count: 0, now: NOW, loading: true }) }),
      /共\s*0\s*颗/],
  ])('%s 加载态列表计数不出现真实感 0', (mode, render, forbidden) => {
    const html = render()
    expect(html).not.toMatch(forbidden)
    expect(html).toContain('<span class="section-sub">', `${mode} 列表计数容器`)
    expect(html).toContain(COPY.common.placeholder)
  })
})

// ── R2-05 图例与当前编码一致 ───────────────────────────────────────────────
describe('R2-05 图例', () => {
  const renderLegend = (props) => renderToStaticMarkup(<Legend {...props} />)
  const titleOf = (html) =>
    textOfHtml(html.match(/<h2[^>]*id="legend-title"[^>]*>([\s\S]*?)<\/h2>/)?.[1] || '')
  const noteOf = (html) =>
    textOfHtml(html.match(/<p class="legend-note">([\s\S]*?)<\/p>/)?.[1] || '')
  const itemsOf = (html) =>
    [...html.matchAll(/<span class="legend-item">[\s\S]*?<span class="legend-label">([\s\S]*?)<\/span>/g)]
      .map((m) => textOfHtml(m[1]))
  const colorsOf = (html) =>
    [...html.matchAll(/background\s*:\s*rgb\(([^)]*)\)/g)].map((m) => m[1].split(',').map((v) => Number(v.trim())))

  it('地震 heatmap=true：标题「地震热力」，说明与色阶改为密度口径', () => {
    const html = renderLegend({ mode: 'quake', colorBy: 'mag', heatmap: true })
    expect(titleOf(html)).toContain('地震热力')
    const note = noteOf(html)
    expect(note).toContain('颜色越暖表示震中越密集')
    // 热力图模式下 App 关闭了扩散脉冲（pulseSource 返回 null），图例不得再声称有扩散圈
    expect(note).toContain('热力图模式下不显示扩散圈')
    expect(note).not.toContain('扩散圈 = 24h 内 M4.5+')
    expect(itemsOf(html)).not.toContain('M<3')
    expect(colorsOf(html).length).toBeGreaterThanOrEqual(3)
  })

  it('地震 heatmap=false：保持震级 / 深度口径', () => {
    const mag = renderLegend({ mode: 'quake', colorBy: 'mag', heatmap: false })
    expect(titleOf(mag)).toContain('震级')
    expect(itemsOf(mag)).toContain('M<3')
    const depth = renderLegend({ mode: 'quake', colorBy: 'depth', heatmap: false })
    expect(titleOf(depth)).toContain('震源深度')
    expect(itemsOf(depth)).toContain('<10km')
  })

  it('船舶 shipColorBy=country：标题「国籍着色」，说明哈希配色，不列船型色块', () => {
    const html = renderLegend({ mode: 'ship', shipColorBy: 'country' })
    expect(titleOf(html)).toContain('国籍着色')
    expect(noteOf(html)).toMatch(/同一国家同色|国家名称哈希/)
    const items = itemsOf(html)
    for (const label of Object.values(SHIP_TYPE_LABELS)) {
      expect(items, `不应出现船型色块 ${label}`).not.toContain(label)
    }
  })

  it('船舶 shipColorBy=speed：标题「航速（节）」，5–6 档速度色块', () => {
    const html = renderLegend({ mode: 'ship', shipColorBy: 'speed' })
    expect(titleOf(html)).toContain('航速')
    expect(titleOf(html)).toContain('节')
    const items = itemsOf(html)
    expect(items.length).toBeGreaterThanOrEqual(5)
    expect(items.length).toBeLessThanOrEqual(6)
    const joined = items.join(' ')
    expect(joined).toContain('0')
    expect(joined).toContain('20')
  })

  it('船舶 shipColorBy=type：保持现有船型图例', () => {
    const html = renderLegend({ mode: 'ship', shipColorBy: 'type' })
    expect(titleOf(html)).toContain('船型')
    expect(itemsOf(html)).toContain(SHIP_TYPE_LABELS.container)
  })

  it('卫星说明与实现一致，不再写「点大小~轨道高度」', () => {
    const html = renderLegend({ mode: 'satellite', colorBy: 'mag' })
    const note = noteOf(html)
    expect(note).toContain('颜色/大小按星座分组')
    expect(note).toContain('3D 地球可拖拽/缩放/旋转')
    expect(note).toContain('点击卫星查看档案')
    expect(note).not.toContain('点大小~轨道高度')
  })
})

// ── R2-06 移动端顶栏 / 面板标题无障碍 ──────────────────────────────────────
describe('R2-06 顶栏紧凑状态与品牌', () => {
  const html = renderToStaticMarkup(<App />)
  const updatedTag = tagsOf(html, 'span').find((t) => attr(t, 'class')?.match(/\bupdated\b/))
  const compactTag = tagsOf(html, 'span').find((t) => attr(t, 'class')?.includes('status-compact'))

  it('桌面 .updated 带完整状态 title', () => {
    expect(updatedTag, '.updated').toBeTruthy()
    const title = attr(updatedTag, 'title')
    expect(title, '.updated title').toBeTruthy()
    const inner = textOfHtml(html.match(/<span class="updated[^"]*"[^>]*>([\s\S]*?)<\/span>/)?.[1] || '')
    expect(inner).toMatch(/加载/)
    expect(title).toBe(inner)
  })

  it('窄屏紧凑状态文本存在、可读且带完整 title（不是纯颜色点）', () => {
    expect(compactTag, '.status-compact').toBeTruthy()
    const m = html.match(/<span[^>]*class="[^"]*status-compact[^"]*"[^>]*>([\s\S]*?)<\/span>/)
    const text = textOfHtml(m?.[1] || '')
    expect(text).toMatch(/加载中/)
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(attr(compactTag, 'aria-hidden')).toBeNull()
    const title = attr(compactTag, 'title')
    expect(title, '.status-compact title').toBeTruthy()
    expect(title).toMatch(/加载/)
    // 完整状态同时供读屏使用，不只是 hover 提示
    expect(attr(compactTag, 'aria-label')).toBe(title)
  })
})

describe('R2-06 / R2-07 tab 与面板标题图标', () => {
  const html = renderToStaticMarkup(<App />)
  const tabMatches = [...html.matchAll(/<button\b([^>]*role="tab"[^>]*)>([\s\S]*?)<\/button>/g)]
    .map((m) => ({ attrs: m[1], tag: `<button${m[1]}>`, inner: m[2] }))
  const LABELS = ['台风', '地震', '航班', '卫星', '船舶']

  it('每个 tab 的 aria-label 是纯中文模块名', () => {
    expect(tabMatches).toHaveLength(5)
    tabMatches.forEach((tab, i) => {
      const label = attr(tab.tag, 'aria-label')
      expect(label, `tab ${i} aria-label`).toBe(LABELS[i])
      expect(label).toMatch(/^[一-鿿]+$/)
    })
  })

  it('tab 图标包在 aria-hidden 容器里，可访问名称不含 emoji', () => {
    for (const tab of tabMatches) {
      const visible = textOfHtml(stripAriaHidden(tab.inner))
      expect(visible).toBe(attr(tab.tag, 'aria-label'))
      expect(visible).not.toMatch(/\p{Extended_Pictographic}/u)
      const decorative = [...tab.inner.matchAll(/<span[^>]*aria-hidden="true"[^>]*>([^<]*)<\/span>/g)]
        .map((m) => m[1])
      expect(decorative.some((t) => /\p{Extended_Pictographic}/u.test(t)), '图标应为装饰元素').toBe(true)
    }
  })

  const panelHtml = {
    typhoon: renderTyphoon(),
    quake: renderQuake(),
    flight: renderFlight(),
    satellite: renderSat(),
    ship: renderShip(),
  }

  it.each(Object.keys(panelHtml))('%s 面板 h2 的可访问名称不含 emoji', (mode) => {
    const h2 = panelHtml[mode].match(new RegExp(`<h2[^>]*id="${mode}-title"[^>]*>([\\s\\S]*?)</h2>`))
    expect(h2, `${mode} h2`).toBeTruthy()
    const accessible = textOfHtml(stripAriaHidden(h2[1]))
    expect(accessible.length).toBeGreaterThan(0)
    expect(accessible).toMatch(/^[一-鿿 ]+$/)
    expect(accessible).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it.each(Object.keys(panelHtml))('%s 面板保留了装饰图标且标记 aria-hidden', (mode) => {
    const decorative = [...panelHtml[mode].matchAll(/<span[^>]*aria-hidden="true"[^>]*>([^<]*)<\/span>/g)]
      .map((m) => m[1])
    expect(decorative.some((t) => /\p{Extended_Pictographic}/u.test(t)), `${mode} 装饰图标`).toBe(true)
  })
})

// ── R2-06 卫星 reason 折叠 / notice 去重 ───────────────────────────────────
describe('R2-06 卫星状态详情折叠', () => {
  it('原因列表收进可折叠的 <details>（summary=状态详情）', () => {
    const status = tleStatusCopy({
      count: 10, now: NOW, updatedAt: NOW, tleAge: 3600e3, tleStatus: 'fresh',
      degraded: true, degradedReasons: ['clock-skew'], sourceNotes: ['worker-failed'],
    })
    const html = renderSat({ status, tleWarn: true })
    const details = html.match(/<details[^>]*>[\s\S]*?<\/details>/)
    expect(details, '<details>').toBeTruthy()
    expect(details[0]).toContain('<summary')
    expect(textOfHtml(details[0].match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] || '')).toContain('状态详情')
    expect(details[0]).toContain('gp-reason-list')
    expect(details[0]).toContain('时钟')
    // StateBlock 已表达降级/快照时不再重复 notice-tip
    expect(html).not.toContain('class="notice-tip"')
  })
})

// ── R2-07 HelpPanel / SatelliteGlobe ──────────────────────────────────────
describe('R2-07 HelpPanel 对话框语义', () => {
  const html = renderToStaticMarkup(<HelpPanel guideId="overview" onClose={noop} />)

  it('aside 声明 role=dialog / aria-modal，同时保留既有 id 与关闭按钮', () => {
    const aside = tagsOf(html, 'aside').find((t) => attr(t, 'id') === 'help-panel')
    expect(aside, 'help panel aside').toBeTruthy()
    expect(attr(aside, 'role')).toBe('dialog')
    expect(attr(aside, 'aria-modal')).toBe('true')
    expect(attr(aside, 'aria-labelledby')).toBe('help-title')
    expect(html).toContain('id="help-title"')
    const close = buttonsOf(html).find((b) => (attr(b.tag, 'aria-label') || '').includes('关闭'))
    expect(close, '关闭按钮').toBeTruthy()
  })
})

describe('R2-07 / A-25 SatelliteGlobe canvas 语义与键盘控制', () => {
  it('canvas 是 role=img、可聚焦（tabindex=0），aria-label/describedby 说明键盘操作并有关联帮助与按钮', () => {
    const html = renderToStaticMarkup(
      <SatelliteGlobe
        positionsRef={{ current: [] }}
        frameRef={{ current: 0 }}
        visibleGroupsRef={{ current: {} }}
        selected={null}
        orbitPath={[]}
        showFootprint={false}
        onClick={noop}
        focusNonce={null}
      />
    )
    const canvas = tagsOf(html, 'canvas')[0]
    expect(canvas, 'canvas').toBeTruthy()
    expect(attr(canvas, 'role')).toBe('img')
    const label = attr(canvas, 'aria-label') || ''
    expect(label).toMatch(/地球/)
    expect(label).toMatch(/拖拽|滚轮|点击卫星/)
    expect(label).toMatch(/方向键/)
    expect(label).toMatch(/PageUp\/PageDown/)
    expect(label).toMatch(/Home/)
    // A-25：canvas 支持真实键盘控制后必须可聚焦；旧断言“不提供 tabIndex”已与实现冲突
    expect(attr(canvas, 'tabindex')).toBe('0')
    const describedBy = attr(canvas, 'aria-describedby')
    expect(describedBy).toBeTruthy()
    const help = html.match(new RegExp(`<p[^>]*id="${describedBy}"[^>]*>([\\s\\S]*?)</p>`))
    expect(help, '键盘帮助文本').toBeTruthy()
    expect(help[1]).toContain('方向键')
    expect(help[1]).toContain('缩放')
    expect(help[1]).toContain('重置')
    const labels = buttonsOf(html).map((b) => attr(b.tag, 'aria-label'))
    expect(labels.some((l) => l && l.includes('放大'))).toBe(true)
    expect(labels.some((l) => l && l.includes('缩小'))).toBe(true)
    expect(labels.some((l) => l && l.includes('重置'))).toBe(true)
  })
})
