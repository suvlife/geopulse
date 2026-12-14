import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { getHeatmapLayerState } from '../src/layers/heatmapState.js'

// 用可控替身顶替真实聚合层:验证"加载期间有占位、就绪后渲染真图层、失败可回退"
vi.mock('@deck.gl/aggregation-layers', () => {
  return {
    HeatmapLayer: class FakeHeatmapLayer {
      constructor(props) {
        this.props = props
        this.id = props.id
      }
    },
  }
})

const { buildQuakeLayers, loadHeatmapLayer, resetHeatmapLoader } = await import('../src/layers/quakeLayers.js')

const quakes = [
  { id: 'a', coord: [120, 20], depth: 10, mag: 5.2, time: 1 },
  { id: 'b', coord: [121, 21], depth: 30, mag: 4.1, time: 2 },
]

const heatLayer = () => buildQuakeLayers({ quakes, colorBy: 'mag', heatmap: true, onClick: () => {} })[0]

describe('quakeLayers 热力图按需加载', () => {
  beforeEach(() => {
    resetHeatmapLoader()
  })

  afterEach(() => {
    vi.doUnmock('@deck.gl/aggregation-layers')
    vi.resetModules()
  })

  it('默认散点模式返回普通散点图层,不创建复合层', () => {
    const layers = buildQuakeLayers({ quakes, colorBy: 'mag', heatmap: false, onClick: () => {} })
    expect(layers).toHaveLength(1)
    expect(layers[0].id).toBe('quakes')
    expect(layers[0].isComposite).toBeFalsy()
  })

  it('热力图模式返回复合图层,构造本身不加载 chunk', () => {
    const layer = heatLayer()
    expect(layer.id).toBe('quake-heat')
    expect(layer.isComposite).toBe(true)
    // 加载发生在 initializeState(deck 生命周期内),构造阶段不会拉 chunk
    expect(layer.state).toBeUndefined()
  })

  it('chunk 未就绪时用散点占位,地图不空白', () => {
    const layer = heatLayer()
    layer.state = { HeatmapLayer: null }
    const sub = layer.renderLayers()
    expect(sub).toHaveLength(1)
    expect(sub[0].id).toBe('quake-heat-placeholder')
    expect(sub[0].props.data).toBe(quakes)
    expect(sub[0].props.pickable).toBe(true)
  })

  it('chunk 就绪后渲染真正的 HeatmapLayer,且参数与原实现一致', async () => {
    const mod = await loadHeatmapLayer()
    const layer = heatLayer()
    layer.state = { HeatmapLayer: mod.HeatmapLayer }
    const sub = layer.renderLayers()
    expect(sub).toHaveLength(1)
    expect(sub[0]).toBeInstanceOf(mod.HeatmapLayer)
    expect(sub[0].id).toBe('quake-heat-impl')
    expect(sub[0].props.data).toBe(quakes)
    expect(sub[0].props.radiusPixels).toBe(46)
    expect(sub[0].props.intensity).toBe(1.1)
    expect(sub[0].props.colorRange).toHaveLength(6)
    expect(sub[0].props.getWeight(quakes[0])).toBe(Math.pow(2, quakes[0].mag))
  })

  it('模块级缓存:并发/重复调用共用同一个 import Promise(只发一次请求)', async () => {
    expect(getHeatmapLayerState()).toBe('idle')
    const p1 = loadHeatmapLayer()
    expect(getHeatmapLayerState()).toBe('loading')
    const p2 = loadHeatmapLayer()
    expect(p2).toBe(p1)
    const mod = await p1
    expect(mod.HeatmapLayer).toBeTypeOf('function')
    expect(getHeatmapLayerState()).toBe('ready')
  })

  it('深度着色 + 热力占位/失败回退散点时保留 ≥70km 白色外圈层（图例与地图口径一致）', () => {
    const mixed = [
      ...quakes,
      { id: 'deep', coord: [122, 22], depth: 70, mag: 4.8, time: 3 },
    ]
    const layers = buildQuakeLayers({ quakes: mixed, colorBy: 'depth', heatmap: true })
    const layer = layers[0]
    layer.state = { HeatmapLayer: null }
    const sub = layer.renderLayers()
    const ids = sub.map((l) => l.id)
    expect(ids).toContain('quake-heat-placeholder')
    expect(ids).toContain('quake-depth-rings')
    expect(sub.find((l) => l.id === 'quake-depth-rings').props.data.map((q) => q.id)).toEqual(['deep'])
  })

  it('resetHeatmapLoader 之后允许重新加载', async () => {
    const p1 = loadHeatmapLayer()
    await p1
    resetHeatmapLoader()
    const p2 = loadHeatmapLayer()
    expect(p2).not.toBe(p1)
    await p2
  })

  it('空数据不创建任何图层', () => {
    expect(buildQuakeLayers({ quakes: [], colorBy: 'mag', heatmap: true })).toEqual([])
  })

  it('chunk 加载失败时报错并回退散点,且允许下次重试', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.resetModules()
    vi.doMock('@deck.gl/aggregation-layers', () => {
      throw new Error('chunk 404')
    })
    const freshState = await import('../src/layers/heatmapState.js')
    const fresh = await import('../src/layers/quakeLayers.js')
    const layer = fresh.buildQuakeLayers({ quakes, colorBy: 'mag', heatmap: true })[0]
    layer.state = { HeatmapLayer: null }
    const p1 = fresh.loadHeatmapLayer()
    expect(freshState.getHeatmapLayerState()).toBe('loading')
    await expect(p1).rejects.toThrow()
    expect(freshState.getHeatmapLayerState()).toBe('failed')
    expect(errSpy).toHaveBeenCalled()
    expect(layer.renderLayers()[0].id).toBe('quake-heat-placeholder')
    // 失败后清空缓存 → 下次切换热力图会重试
    const p2 = fresh.loadHeatmapLayer()
    expect(p2).not.toBe(p1)
    await expect(p2).rejects.toThrow()
    errSpy.mockRestore()
  })
})
