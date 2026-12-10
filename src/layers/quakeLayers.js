import { CompositeLayer } from '@deck.gl/core'
import { ScatterplotLayer } from '@deck.gl/layers'
import { magColor, depthColor, magRadius } from '../utils/scales.js'

const HEAT_COLORS = [
  [8, 48, 107, 0],
  [33, 113, 181, 90],
  [66, 190, 190, 140],
  [255, 216, 74, 180],
  [255, 128, 60, 220],
  [231, 60, 60, 255],
]

// ── 热力图按需加载 ───────────────────────────────────────────────
// @deck.gl/aggregation-layers(HeatmapLayer)只在 quakeParams.heatmap=true 时用得到,
// 但顶层静态 import 会把整条聚合层依赖链拖进首屏 chunk(实测首屏多约 17kB raw / 5kB gzip,
// dist/assets/index-*.js 里能搜到 HeatmapLayer / AggregationLayer)。
// 改成动态 import:切到热力图时才拉该 chunk;加载期间先用散点占位,地图不空白。
let heatmapPromise = null

export function loadHeatmapLayer() {
  if (!heatmapPromise) {
    heatmapPromise = import('@deck.gl/aggregation-layers').then(
      (mod) => mod,
      (err) => {
        heatmapPromise = null // 允许下次切换热力图时重试
        console.error('[quakeLayers] 热力图模块加载失败,回退散点显示', err)
        throw err
      }
    )
  }
  return heatmapPromise
}

/** 清掉模块级缓存(测试 / HMR 用) */
export function resetHeatmapLoader() {
  heatmapPromise = null
}

// 复合图层:chunk 未就绪时渲染散点占位,就绪后换成真正的 HeatmapLayer。
// 用复合层而不是改 App 的调用方式,是为了保持 buildQuakeLayers 的同步 API。
class LazyHeatmapLayer extends CompositeLayer {
  initializeState() {
    this._disposed = false
    this.state = { HeatmapLayer: null }
    loadHeatmapLayer().then(
      (mod) => {
        // 异步回调可能晚于 finalize(用户已切走),此时不能再碰 deck 状态
        if (!this._disposed) this.setState({ HeatmapLayer: mod.HeatmapLayer })
      },
      () => {
        /* 已在 loader 里报错,保持散点占位 */
      }
    )
  }

  finalizeState() {
    this._disposed = true
  }

  renderLayers() {
    const { HeatmapLayer } = this.state
    const { id, data, getPosition, getWeight, radiusPixels, intensity, colorRange, placeholderProps } = this.props
    if (!HeatmapLayer) {
      return placeholderProps ? [new ScatterplotLayer(placeholderProps)] : []
    }
    return [
      new HeatmapLayer({ id: `${id}-impl`, data, getPosition, getWeight, radiusPixels, intensity, colorRange }),
    ]
  }
}

LazyHeatmapLayer.layerName = 'LazyHeatmapLayer'

// 静态图层：仅在数据/配置变化时重建
export function buildQuakeLayers({ quakes, colorBy, heatmap, onClick }) {
  if (!quakes.length) return []
  const colorFn = colorBy === 'depth' ? (d) => depthColor(d.depth) : (d) => magColor(d.mag)
  const scatterProps = {
    id: 'quakes',
    data: quakes,
    pickable: true,
    getPosition: (d) => d.coord,
    getRadius: (d) => magRadius(d.mag) * 1000,
    radiusUnits: 'meters',
    radiusMinPixels: 2.5,
    radiusMaxPixels: 40,
    getFillColor: (d) => [...colorFn(d), 185],
    stroked: true,
    getLineColor: [255, 255, 255, 60],
    lineWidthMinPixels: 0.5,
    onClick,
    updateTriggers: { getFillColor: [colorBy] },
  }
  if (heatmap) {
    return [
      new LazyHeatmapLayer({
        id: 'quake-heat',
        data: quakes,
        getPosition: (d) => d.coord,
        getWeight: (d) => Math.pow(2, d.mag),
        radiusPixels: 46,
        intensity: 1.1,
        colorRange: HEAT_COLORS,
        // chunk 加载期间(通常 <300ms)先渲染散点,避免地图空白
        placeholderProps: { ...scatterProps, id: 'quake-heat-placeholder' },
      }),
    ]
  }
  return [new ScatterplotLayer(scatterProps)]
}

// 动画图层：由 rAF 循环直接驱动，不经过 React 渲染
export function quakePulseLayers(recent, t) {
  if (!recent.length) return []
  const phase = (t % 1600) / 1600
  return [
    new ScatterplotLayer({
      id: 'quake-pulse',
      data: recent,
      getPosition: (d) => d.coord,
      getRadius: (d) => Math.max(4, magRadius(d.mag) * 1.8) * (1 + phase * 2.4),
      radiusUnits: 'pixels',
      radiusMaxPixels: 120,
      stroked: true,
      filled: false,
      getLineColor: (d) => [...magColor(d.mag), Math.round(190 * (1 - phase))],
      lineWidthMinPixels: 1.6,
      updateTriggers: { getRadius: [t], getLineColor: [t] },
    }),
  ]
}
