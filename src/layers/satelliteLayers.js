import { BitmapLayer, ScatterplotLayer, PathLayer, TextLayer } from '@deck.gl/layers'
import { TileLayer } from '@deck.gl/geo-layers'
import { _GlobeView } from '@deck.gl/core'
import { reuseLayer, stableFilter, endLayerCachePass, clearLayerCache } from './layerCache.js'
// 常量表放在零依赖模块里:首屏(Legend / SatellitePanel)从那里取,
// 不必为了两张表把 @deck.gl/geo-layers 拉进首屏 chunk。
import { GROUP_COLORS, GROUP_LABELS, GROUP_RADIUS_PX } from './satelliteGroups.js'

// 兼容既有导入方:仍从本文件 re-export,但首屏组件请直接用 satelliteGroups.js
export { GROUP_COLORS, GROUP_LABELS, GROUP_RADIUS_PX }

// 像素半径上下限必须是 number(A-30):deck.gl 把 radiusMinPixels/radiusMaxPixels
// 声明为 uniform,传函数会被忽略或退化成 NaN。分组差异由 getRadius(米) 表达。
export const SAT_RADIUS_MIN_PIXELS = 1.5
export const SAT_RADIUS_MAX_PIXELS = 8

// 地球纹理:Esri World Dark Gray(免费、无需 Key)
// 原 CARTO dark_all 栅格现在返回 "API KEY REQUIRED" 水印,CelesTrak/OSM 之外最稳的免费暗色底图
const RASTER_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'

// 星下点覆盖圈:按轨道高度算真实地平线半径 R·acos(R/(R+h)),
// 固定 400km 会把 1000km 高的卫星覆盖圈画小一个数量级
function footprintRing(lon, lat, alt, radiusKm) {
  const R = 6371
  const h = Math.max(0, alt || 0) / 1000
  const radius = radiusKm ?? R * Math.acos(Math.min(1, R / (R + h)))
  const alpha = (radius / R) * (180 / Math.PI)
  const ring = []
  for (let b = 0; b <= 360; b += 10) {
    const br = (b * Math.PI) / 180
    const latRad = (lat * Math.PI) / 180
    const dLat = Math.asin(
      Math.sin(latRad) * Math.cos((alpha * Math.PI) / 180) +
      Math.cos(latRad) * Math.sin((alpha * Math.PI) / 180) * Math.cos(br)
    )
    const dLon = (lon * Math.PI) / 180 + Math.atan2(
      Math.sin(br) * Math.sin((alpha * Math.PI) / 180) * Math.cos(latRad),
      Math.cos((alpha * Math.PI) / 180) - Math.sin(latRad) * Math.sin(dLat)
    )
    ring.push([(dLon * 180) / Math.PI, (dLat * 180) / Math.PI, 0])
  }
  return ring
}

export function getGlobeView() {
  return new _GlobeView({ id: 'globe', resolution: 10 })
}

// 可见卫星集合的稳定过滤缓存(跨帧复用同一个数组实例)
const visibleState = {}

/** Deck 销毁后调用:清掉所有缓存实例(finalize 后的图层不能被新 Deck 复用) */
export function resetSatelliteLayerCache() {
  clearLayerCache()
  visibleState.items = null
  visibleState.key = null
  visibleState.out = null
  visibleState.flags = null
}

// 判断轨道点是否在相机朝向的一侧(中心角 < 90° 为近侧)
function isNearSide(lon, lat, camLon, camLat) {
  const la1 = (camLat * Math.PI) / 180
  const la2 = (lat * Math.PI) / 180
  const dLon = ((lon - camLon) * Math.PI) / 180
  const cosc = Math.sin(la1) * Math.sin(la2) + Math.cos(la1) * Math.cos(la2) * Math.cos(dLon)
  return cosc > 0
}

// 把轨道按近/远侧拆成若干段,近侧亮远侧暗,避免远侧穿透地球的视觉混乱
function splitOrbitByVisibility(path, camLon, camLat) {
  const near = [], far = []
  let cur = null
  for (let i = 0; i < path.length; i++) {
    const [lon, lat, alt] = path[i]
    const side = isNearSide(lon, lat, camLon, camLat) ? 'near' : 'far'
    if (cur && cur.side !== side) {
      // 切换侧时把当前点也加入上一段结尾,保证连续
      cur.points.push([lon, lat, alt])
      ;(cur.side === 'near' ? near : far).push(cur.points)
      cur = { side, points: [[lon, lat, alt]] }
    } else if (cur) {
      cur.points.push([lon, lat, alt])
    } else {
      cur = { side, points: [[lon, lat, alt]] }
    }
  }
  if (cur && cur.points.length) (cur.side === 'near' ? near : far).push(cur.points)
  return { near, far }
}

export function buildSatelliteLayers({ satellites, selected, orbitPath, visibleGroups, showFootprint, frame, camera }) {
  const layers = []

  try {
    // 地球纹理:必须写深度,否则远侧轨道会穿透地球可见。
    // props 恒定 → 全局只建一次实例并跨帧复用,避免每帧 propsChanged 触发
    // TileLayer 清空全部瓦片子图层(重建 BitmapLayer + 纹理重传)。
    layers.push(
      reuseLayer('globe-tiles', [], () => new TileLayer({
        id: 'globe-tiles',
        data: RASTER_TILES,
        minZoom: 0,
        maxZoom: 13,
        tileSize: 256,
        parameters: { depthWriteEnabled: true, depthTest: true },
        renderSubLayers: (props) => {
          const { bbox: { west, south, east, north } } = props.tile
          return new BitmapLayer(props, {
            data: null,
            image: props.data,
            bounds: [west, south, east, north],
            parameters: { depthWriteEnabled: true, depthTest: true },
          })
        },
        onTileError: () => {},
      }))
    )

    if (!satellites.length) return layers

    // 分组过滤 + 按组着色;成员集合不变时复用同一个数组实例,
    // 让 deck 只重算 getPosition 属性,而不是 invalidateAll
    const visible = stableFilter(
      visibleState,
      satellites,
      visibleGroups,
      (s) => visibleGroups[s.group] !== false && s.alt > 0
    )

    // 选中卫星:完整轨道线(近侧亮、远侧暗)。只依赖 orbitPath 与相机,
    // 相机静止时(常见:只是卫星在动)跨帧复用同一批 PathLayer 实例
    if (selected && orbitPath?.length > 1) {
      const cam = camera || { lon: selected.lon, lat: selected.lat }
      const camLon = cam.lon ?? 0
      const camLat = cam.lat ?? 0
      const { near, far } = splitOrbitByVisibility(orbitPath, camLon, camLat)
      const mk = (segments, color, widthPx, side) => segments.map((seg, i) => reuseLayer(
        `sel-orbit-${side}-${i}`,
        [orbitPath, orbitPath.length, camLon, camLat, side, i],
        () => new PathLayer({
          id: `sel-orbit-${side}-${i}`,
          data: [{ path: seg }],
          getPath: (d) => d.path,
          getColor: color,
          getWidth: widthPx,
          widthUnits: 'pixels',
          jointRounded: true,
          parameters: { depthTest: true, depthWriteEnabled: false },
        })
      ))
      layers.push(...mk(far, [255, 255, 255, 60], 1.2, 'far'))
      layers.push(...mk(near, [255, 255, 255, 230], 2, 'near'))
    }

    // 选中卫星覆盖圈(位置随卫星移动 → 把经纬高放进 deps,位置不变才复用)
    if (selected && showFootprint) {
      layers.push(
        reuseLayer('sel-footprint', [selected, selected.lon, selected.lat, selected.alt], () => new PathLayer({
          id: 'sel-footprint',
          data: [selected],
          getPath: (d) => footprintRing(d.lon, d.lat, d.alt),
          getColor: [255, 255, 255, 90],
          getWidth: 1.2,
          widthUnits: 'pixels',
        }))
      )
    }

    // 选中卫星高亮点
    if (selected) {
      layers.push(
        reuseLayer('sel-highlight', [selected, selected.lon, selected.lat, selected.alt], () => new ScatterplotLayer({
          id: 'sel-highlight',
          data: [selected],
          getPosition: (d) => [d.lon, d.lat, d.alt],
          getRadius: 120000,
          radiusUnits: 'meters',
          radiusMinPixels: 7,
          radiusMaxPixels: 16,
          getFillColor: [255, 255, 255, 240],
          stroked: true,
          getLineColor: [...(GROUP_COLORS[selected.group] || GROUP_COLORS.others), 220],
          lineWidthMinPixels: 2,
        }))
      )
    }

    // 卫星散点(全量);位置被 rAF 原地更新,用 frame 作 updateTrigger 强制重读。
    // 这一层必须每帧新建实例(否则 deck 收不到新的 updateTrigger),
    // 但 data 数组引用保持稳定 → 只重算位置属性
    layers.push(
      new ScatterplotLayer({
        id: 'satellites',
        data: visible,
        pickable: true,
        getPosition: (d) => [d.lon, d.lat, d.alt],
        getRadius: (d) => {
          if (d.id === selected?.id) return 0 // 选中点用高亮层
          return GROUP_RADIUS_PX[d.group] || GROUP_RADIUS_PX.others
        },
        // 像素半径 + 数值上下限:deck.gl 的 radiusMin/MaxPixels 是 number,不可传函数
        radiusUnits: 'pixels',
        radiusMinPixels: SAT_RADIUS_MIN_PIXELS,
        radiusMaxPixels: SAT_RADIUS_MAX_PIXELS,
        // 颜色之外的第二线索:描边让密集星点在暗底上仍可分辨
        stroked: true,
        getLineColor: [10, 14, 26, 180],
        lineWidthMinPixels: 0.6,
        getFillColor: (d) => [...(GROUP_COLORS[d.group] || GROUP_COLORS.others), 220],
        updateTriggers: {
          getPosition: [frame],
          getFillColor: [visibleGroups],
          getRadius: [selected?.id],
        },
      })
    )

    // 选中卫星标签
    if (selected) {
      layers.push(
        reuseLayer('sel-label', [selected, selected.lon, selected.lat, selected.alt], () => new TextLayer({
          id: 'sel-label',
          data: [selected],
          getPosition: (d) => [d.lon, d.lat, d.alt],
          getText: (d) => d.name,
          getSize: 14,
          getColor: [255, 255, 255, 240],
          getPixelOffset: [0, -22],
          background: true,
          getBackgroundColor: [10, 14, 26, 190],
          backgroundPadding: [6, 3],
          characterSet: 'auto',
          fontFamily: 'system-ui, sans-serif',
        }))
      )
    }

    return layers
  } finally {
    // 淘汰本轮没用到的缓存实例(它们已被 deck finalize,不能再复用)
    endLayerCachePass()
  }
}
