import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { reuseLayer, stableFilter, clearLayerCache } from '../src/layers/layerCache.js'
import { createFrameGate } from '../src/layers/frameGate.js'
import { buildSatelliteLayers, resetSatelliteLayerCache } from '../src/layers/satelliteLayers.js'

const makeSats = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: String(i),
    norad: String(i),
    name: `SAT-${i}`,
    group: i % 2 ? 'starlink' : 'stations',
    lon: i,
    lat: 10,
    alt: 500000,
  }))

const GROUPS = { starlink: true, stations: true, others: true }

const build = (overrides = {}) =>
  buildSatelliteLayers({
    satellites: makeSats(4),
    selected: null,
    orbitPath: [],
    visibleGroups: GROUPS,
    showFootprint: false,
    frame: 1,
    camera: { lon: 0, lat: 0 },
    ...overrides,
  })

const byId = (layers, id) => layers.filter((l) => l.id === id || l.id.startsWith(id))

describe('reuseLayer', () => {
  beforeEach(() => clearLayerCache())

  it('returns the same instance while deps are unchanged', () => {
    const factory = () => ({ id: 'x', n: Math.random() })
    const a = reuseLayer('x', [1, 'a'], factory)
    const b = reuseLayer('x', [1, 'a'], factory)
    expect(b).toBe(a)
  })

  it('rebuilds when any dep changes', () => {
    const factory = () => ({ id: 'x' })
    const a = reuseLayer('x', [1], factory)
    const b = reuseLayer('x', [2], factory)
    expect(b).not.toBe(a)
  })

  it('keeps entries independent per key', () => {
    const a = reuseLayer('a', [1], () => ({ id: 'a' }))
    const b = reuseLayer('b', [1], () => ({ id: 'b' }))
    expect(a).not.toBe(b)
    expect(reuseLayer('a', [1], () => ({ id: 'a' }))).toBe(a)
  })

  it('uses Object.is semantics for NaN deps', () => {
    const factory = () => ({ id: 'x' })
    const a = reuseLayer('x', [NaN], factory)
    expect(reuseLayer('x', [NaN], factory)).toBe(a)
  })
})

describe('stableFilter', () => {
  it('returns the same array instance while membership is unchanged', () => {
    const state = {}
    const items = makeSats(5)
    const pred = (s) => s.alt > 0
    const first = stableFilter(state, items, GROUPS, pred)
    // 位置被上游原地更新(真实场景:每帧改写 lon/lat/alt)
    items.forEach((s) => { s.lon += 1 })
    const second = stableFilter(state, items, GROUPS, pred)
    expect(second).toBe(first)
    expect(second).toHaveLength(5)
  })

  it('returns a new array when membership changes', () => {
    const state = {}
    const items = makeSats(5)
    const pred = (s) => s.alt > 0
    const first = stableFilter(state, items, GROUPS, pred)
    items[2].alt = -1
    const second = stableFilter(state, items, GROUPS, pred)
    expect(second).not.toBe(first)
    expect(second).toHaveLength(4)
    expect(second).not.toContain(items[2])
  })

  it('rebuilds when the key changes', () => {
    const state = {}
    const items = makeSats(5)
    const pred = (s) => GROUPS_VISIBLE[s.group] !== false
    const GROUPS_VISIBLE = { starlink: true, stations: true }
    const first = stableFilter(state, items, GROUPS_VISIBLE, pred)
    const next = { starlink: false, stations: true }
    const second = stableFilter(state, items, next, (s) => next[s.group] !== false)
    expect(second).not.toBe(first)
    expect(second).toHaveLength(3)
  })

  it('rebuilds when the items array identity changes', () => {
    const state = {}
    const pred = (s) => s.alt > 0
    const first = stableFilter(state, makeSats(3), GROUPS, pred)
    const second = stableFilter(state, makeSats(3), GROUPS, pred)
    expect(second).not.toBe(first)
  })

  it('stays correct when the array is mutated in place (push)', () => {
    const state = {}
    const items = makeSats(2)
    const pred = (s) => s.alt > 0
    const first = stableFilter(state, items, GROUPS, pred)
    items.push({ id: '9', norad: '9', name: 'NEW', group: 'stations', lon: 0, lat: 0, alt: 400000 })
    const second = stableFilter(state, items, GROUPS, pred)
    expect(second).not.toBe(first)
    expect(second).toHaveLength(3)
  })
})

describe('createFrameGate', () => {
  it('renders the first frame immediately', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 0, 0, 16)).toBe(true)
  })

  it('skips when neither frame nor camera changed', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 10, 20, 16)).toBe(true)
    expect(gate.shouldRender(1, 10, 20, 200)).toBe(false)
  })

  it('throttles rebuilds inside the min interval', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 0, 0, 100)).toBe(true)
    expect(gate.shouldRender(2, 0, 0, 120)).toBe(false)
    expect(gate.shouldRender(2, 0, 0, 170)).toBe(true)
  })

  it('rebuilds on camera movement even when the frame is unchanged', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 10, 20, 100)).toBe(true)
    expect(gate.shouldRender(1, 11, 20, 200)).toBe(true)
  })

  it('ignores sub-0.01° camera jitter', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 10, 20, 100)).toBe(true)
    expect(gate.shouldRender(1, 10.001, 20.001, 200)).toBe(false)
  })

  it('forces a redraw after invalidate()', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, 0, 0, 100)).toBe(true)
    expect(gate.shouldRender(1, 0, 0, 200)).toBe(false)
    gate.invalidate()
    expect(gate.shouldRender(1, 0, 0, 200)).toBe(true)
  })

  it('treats non-finite camera values as 0', () => {
    const gate = createFrameGate({ minInterval: 66 })
    expect(gate.shouldRender(1, undefined, undefined, 100)).toBe(true)
    expect(gate.shouldRender(1, 0, 0, 200)).toBe(false)
  })
})

describe('buildSatelliteLayers 图层复用', () => {
  beforeEach(() => resetSatelliteLayerCache())

  it('reuses the globe TileLayer instance across frames', () => {
    const a = build({ frame: 1 })
    const b = build({ frame: 2 })
    expect(a[0].id).toBe('globe-tiles')
    expect(b[0]).toBe(a[0])
  })

  it('reuses the globe TileLayer instance across camera moves', () => {
    const a = build({ camera: { lon: 0, lat: 0 } })
    const b = build({ camera: { lon: 120, lat: 40 } })
    expect(b[0]).toBe(a[0])
  })

  it('keeps the satellites layer data array identity while membership is unchanged', () => {
    const sats = makeSats(4)
    const a = build({ satellites: sats, frame: 1 })
    sats.forEach((s) => { s.lon += 0.5 })
    const b = build({ satellites: sats, frame: 2 })
    const la = byId(a, 'satellites')[0]
    const lb = byId(b, 'satellites')[0]
    expect(lb).not.toBe(la) // 散点层每帧重建(位置 updateTrigger)
    expect(lb.props.data).toBe(la.props.data) // 但 data 引用稳定 → deck 不会 invalidateAll
  })

  it('rebuilds the data array when a satellite drops below the surface', () => {
    const sats = makeSats(4)
    const a = build({ satellites: sats, frame: 1 })
    sats[1].alt = -1
    const b = build({ satellites: sats, frame: 2 })
    const lb = byId(b, 'satellites')[0]
    expect(lb.props.data).not.toBe(byId(a, 'satellites')[0].props.data)
    expect(lb.props.data).toHaveLength(3)
  })

  it('rebuilds the data array when a group is toggled off', () => {
    const sats = makeSats(4)
    const a = build({ satellites: sats, visibleGroups: GROUPS })
    const b = build({ satellites: sats, visibleGroups: { ...GROUPS, starlink: false } })
    expect(byId(b, 'satellites')[0].props.data).toHaveLength(2)
    expect(byId(b, 'satellites')[0].props.data).not.toBe(byId(a, 'satellites')[0].props.data)
  })

  it('reuses selected-satellite layers while selection inputs are unchanged', () => {
    const sats = makeSats(4)
    const selected = sats[0]
    const orbitPath = [[0, 0, 400000], [10, 10, 400000], [20, 20, 400000]]
    const args = { satellites: sats, selected, orbitPath, showFootprint: true, camera: { lon: 0, lat: 0 } }
    const a = build({ ...args, frame: 1 })
    const b = build({ ...args, frame: 2 })
    for (const id of ['sel-orbit', 'sel-footprint', 'sel-highlight', 'sel-label']) {
      expect(byId(b, id).length).toBeGreaterThan(0)
      expect(byId(b, id)[0]).toBe(byId(a, id)[0])
    }
  })

  it('rebuilds the selected-satellite layers when the satellite moves', () => {
    const sats = makeSats(4)
    const selected = sats[0]
    const args = { satellites: sats, selected, showFootprint: true, camera: { lon: 0, lat: 0 } }
    const a = build({ ...args, frame: 1 })
    selected.lon += 1 // 上游原地推进位置
    const b = build({ ...args, frame: 2 })
    for (const id of ['sel-footprint', 'sel-highlight', 'sel-label']) {
      expect(byId(b, id)[0]).not.toBe(byId(a, id)[0])
    }
  })

  it('rebuilds the orbit layers when the camera moves', () => {
    const sats = makeSats(4)
    const selected = sats[0]
    const orbitPath = [[0, 0, 400000], [10, 10, 400000], [20, 20, 400000]]
    const a = build({ satellites: sats, selected, orbitPath, camera: { lon: 0, lat: 0 } })
    const b = build({ satellites: sats, selected, orbitPath, camera: { lon: 90, lat: 0 } })
    const nearA = a.filter((l) => l.id.startsWith('sel-orbit-near'))
    const nearB = b.filter((l) => l.id.startsWith('sel-orbit-near'))
    expect(nearB.length).toBeGreaterThan(0)
    expect(nearB[0]).not.toBe(nearA[0])
  })

  it('never returns duplicate layer ids', () => {
    const sats = makeSats(4)
    const layers = build({
      satellites: sats,
      selected: sats[0],
      orbitPath: [[0, 0, 400000], [10, 10, 400000], [200, 10, 400000]],
      showFootprint: true,
    })
    const ids = layers.map((l) => l.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('evicts cached layers that were dropped from the list (deck 不能复用已 finalize 的实例)', () => {
    const sats = makeSats(4)
    const selected = sats[0]
    const first = build({ satellites: sats, selected, showFootprint: true })
    const highlight = byId(first, 'sel-highlight')[0]
    expect(highlight).toBeTruthy()
    // 取消选中 → 高亮层从图层列表消失,deck 会 finalize 它
    build({ satellites: sats, selected: null, showFootprint: true })
    // 再次选中同一个对象:必须拿到全新实例
    const again = build({ satellites: sats, selected, showFootprint: true })
    expect(byId(again, 'sel-highlight')[0]).not.toBe(highlight)
  })

  it('resetSatelliteLayerCache drops every cached instance', () => {
    const a = build()
    resetSatelliteLayerCache()
    const b = build()
    expect(b[0]).not.toBe(a[0])
  })

  it('returns only the tile layer when there are no satellites', () => {
    const layers = build({ satellites: [] })
    expect(layers).toHaveLength(1)
    expect(layers[0].id).toBe('globe-tiles')
  })
})

describe('模块图完整性', () => {
  it('SatelliteGlobe 可被导入(JSX 语法 + deck.gl/图层依赖链解析通过)', async () => {
    const mod = await import('../src/components/SatelliteGlobe.jsx')
    expect(typeof mod.default).toBe('function')
  })

  it('SatelliteGlobeLazy 是单参数组件函数(props 整体透传)', async () => {
    const mod = await import('../src/components/SatelliteGlobeLazy.jsx')
    expect(typeof mod.default).toBe('function')
    expect(mod.default.length).toBe(1)
  })
})

// 集成期修掉的一处真实缺陷:Legend / SatellitePanel 原本从 satelliteLayers.js 取
// GROUP_COLORS / GROUP_LABELS,而后者顶层 import 了 @deck.gl/geo-layers(TileLayer),
// ESM 静态导入会把整条链拉进首屏 chunk —— 懒加载只剩组件自身那 2.9kB。
// 这里用源码静态断言守住边界(不需要真跑打包)。
describe('首屏依赖边界(常量表不得击穿懒加载)', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

  it('satelliteGroups.js 是零依赖模块', () => {
    // 先剥掉行注释:文件头注释里会提到 @deck.gl/geo-layers(说明为什么拆出来)
    const src = read('../src/layers/satelliteGroups.js').replace(/\/\/.*$/gm, '')
    expect(src).not.toMatch(/@deck\.gl/)
    expect(src).not.toMatch(/^\s*import\s/m)
  })

  it('Legend / SatellitePanel 只从 satelliteGroups 取常量,不牵连 satelliteLayers', () => {
    for (const file of ['../src/components/Legend.jsx', '../src/components/SatellitePanel.jsx']) {
      const src = read(file)
      expect(src).toMatch(/satelliteGroups\.js/)
      expect(src).not.toMatch(/from\s+['"][^'"]*satelliteLayers\.js['"]/)
    }
  })

  it('App.jsx 只经由懒加载包装引入卫星地球', () => {
    const src = read('../src/App.jsx')
    expect(src).toMatch(/from\s+['"]\.\/components\/SatelliteGlobeLazy\.jsx['"]/)
    expect(src).not.toMatch(/from\s+['"]\.\/components\/SatelliteGlobe\.jsx['"]/)
  })
})

// 第二轮:地震热力图用的 @deck.gl/aggregation-layers(HeatmapLayer)原本是
// quakeLayers.js 的顶层静态 import,实测被完整打进首屏 chunk(dist/assets/index-*.js
// 里能搜到 HeatmapLayer / AggregationLayer),而它只在 quakeParams.heatmap=true 时用得到。
// 这里用源码静态断言守住边界:只允许动态 import,不允许任何文件静态引入。
describe('首屏依赖边界(热力图按需加载)', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

  it('quakeLayers.js 只动态 import @deck.gl/aggregation-layers', () => {
    const src = stripComments(read('../src/layers/quakeLayers.js'))
    expect(src).not.toMatch(/^\s*import\s[^\n]*@deck\.gl\/aggregation-layers/m)
    expect(src).toMatch(/import\(\s*['"]@deck\.gl\/aggregation-layers['"]\s*\)/)
  })

  it('其它源文件一律不引用 aggregation-layers', () => {
    const files = []
    const walk = (dir) => {
      for (const entry of readdirSync(new URL(dir, import.meta.url), { withFileTypes: true })) {
        if (entry.isDirectory()) walk(`${dir}${entry.name}/`)
        else if (/\.(jsx?|mjs)$/.test(entry.name)) files.push(`${dir}${entry.name}`)
      }
    }
    walk('../src/')
    const offenders = files.filter((f) => {
      if (f.endsWith('layers/quakeLayers.js')) return false
      return stripComments(read(f)).includes('@deck.gl/aggregation-layers')
    })
    expect(offenders).toEqual([])
  })

  it('vite.config.js 不钉住 @deck.gl/*(钉住会把懒加载专用 deck 代码提升回首屏)', () => {
    // 第三轮实测:钉住 @deck.gl/* 的变体 b 首屏 2099.24/604.08 kB,
    // 不钉的变体 d 只有 2057.51/594.33 kB(真实 vite build,口径见 tests/first-screen-budget.mjs)
    const src = stripComments(read('../vite.config.js'))
    expect(src).not.toMatch(/@deck\.gl/)
    expect(src).toMatch(/['"]maplibre-gl['"]/)
    expect(src).toMatch(/['"]satellite\.js['"]/)
  })
})
