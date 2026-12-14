import { IconLayer, ScatterplotLayer, TextLayer, PathLayer } from '@deck.gl/layers'
import {
  SHIP_TYPE_COLORS, SHIP_TYPE_LABELS, SHIP_TYPE_SIZES, PORTS,
  shipSpeedColor, shipCountryColor,
} from '../data/shipData.js'

const lonInRange = (lon, w, e) => (w <= e ? lon >= w && lon <= e : lon >= w || lon <= e)

// 视口裁剪(含标签宽度/高度留白):贴边的标签会被画布裁掉,提前隐藏更诚实
export function inLabelViewport(coord, zoom, bounds) {
  if (!bounds || !Number.isFinite(zoom)) return true
  const [w, s, e, n] = bounds
  if (![w, s, e, n].every(Number.isFinite)) return true
  // 512*2^zoom 像素覆盖 360°经度;按标签约 110px 宽、40px 高预留边距
  const span = w <= e ? e - w : e - w + 360
  let mLon = Math.min(40, 110 * 0.703 / 2 ** zoom)
  let mLat = Math.min(20, 40 * 0.703 / 2 ** zoom)
  if (span < 2 * mLon) mLon = 0
  if (n - s < 2 * mLat) mLat = 0
  return lonInRange(coord[0], w + mLon, e - mLon)
    && coord[1] >= s + mLat && coord[1] <= n - mLat
}

// 港口标记:低缩放只留主要港口;标记不参与标签碰撞,避免某港口标签隐藏时连标记一起消失
export function portMarkerData(zoom, bounds) {
  return PORTS
    .filter((p) => (zoom != null && zoom < 5 ? p.major : true))
    .filter((p) => (bounds ? inLabelViewport(p.coord, zoom, bounds) : true))
    .map((p) => ({
      ...p,
      kind: 'port',
      fullName: p.name,
    }))
}

// —— 标签碰撞避让(A-24) ——
// 自实现确定性屏幕矩形避让:deck.gl CollisionFilterExtension 在 TextLayer 上
// 实际渲染会隐藏全部标签(Chrome 158 实测),且无法在无 WebGL 的单测里验证。
// 这里用 bounds + zoom 把港口投影到像素坐标,主要港口优先占位,重叠/出界标签不输出。
const LABEL_SIZE = 13
const LABEL_OFFSET_Y = -18
const LABEL_PAD_X = 5
const LABEL_PAD_Y = 3
const LABEL_GAP = 4

function labelText(p, compact) {
  return `⚓ ${compact ? p.short : p.name}`
}

function labelPixelSize(text) {
  let w = LABEL_PAD_X * 2
  for (const ch of text) w += ch.codePointAt(0) > 255 ? LABEL_SIZE : LABEL_SIZE * 0.58
  return { w: Math.ceil(w), h: LABEL_SIZE + LABEL_PAD_Y * 2 }
}

function mercatorY(lat) {
  const clamped = Math.max(-85, Math.min(85, lat))
  return Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI / 180) / 2))
}

function labelRect(p, zoom, bounds, compact) {
  const [w, s, e, n] = bounds
  const worldSize = 512 * 2 ** zoom
  const span = w <= e ? e - w : e - w + 360
  const yN = mercatorY(n)
  const yS = mercatorY(s)
  if (!(span > 0) || !(yN > yS)) return null
  let lon = p.coord[0]
  while (lon < w) lon += 360
  while (lon >= w + 360) lon -= 360
  const widthPx = span / 360 * worldSize
  const heightPx = (yN - yS) / (2 * Math.PI) * worldSize
  const x = (lon - w) / 360 * worldSize
  const cy = (yN - mercatorY(p.coord[1])) / (2 * Math.PI) * worldSize + LABEL_OFFSET_Y
  const { w: lw, h: lh } = labelPixelSize(labelText(p, compact))
  const rect = {
    left: x - lw / 2,
    right: x + lw / 2,
    top: cy - lh / 2,
    bottom: cy + lh / 2,
  }
  return { rect, widthPx, heightPx }
}

function rectsOverlap(a, b) {
  return !(a.right + LABEL_GAP <= b.left || a.left >= b.right + LABEL_GAP
    || a.bottom + LABEL_GAP <= b.top || a.top >= b.bottom + LABEL_GAP)
}

// 港口标签数据:低缩放只留主要港口,窄屏用短名,完整名称保留在 tooltip;
// 视野内重叠或贴边会被裁切的标签被剔除,主要港口优先保留。
export function portLabelData(zoom, bounds, compact) {
  const base = PORTS
    .filter((p) => (zoom != null && zoom < 5 ? p.major : true))
    .filter((p) => inLabelViewport(p.coord, zoom, bounds))
    .map((p) => ({
      ...p,
      kind: 'port',
      fullName: p.name,
      label: compact ? p.short : p.name,
    }))
  const canCollide = bounds && [bounds[0], bounds[1], bounds[2], bounds[3]].every(Number.isFinite)
    && Number.isFinite(zoom)
  if (!canCollide) return base

  const ordered = [...base].sort((a, b) => Number(b.major) - Number(a.major))
  const kept = []
  const keptRects = []
  for (const p of ordered) {
    const info = labelRect(p, zoom, bounds, compact)
    if (!info) { kept.push(p); continue }
    const { rect, widthPx, heightPx } = info
    // 出界/贴边会被画布裁切的标签不渲染
    if (rect.left < 2 || rect.top < 2 || rect.right > widthPx - 2 || rect.bottom > heightPx - 2) continue
    if (keptRects.some((r) => rectsOverlap(rect, r))) continue
    kept.push(p)
    keptRects.push(rect)
  }
  // 恢复原始顺序,保持与 PORTS 定义一致的数据顺序
  const keptSet = new Set(kept)
  return base.filter((p) => keptSet.has(p))
}

// 船形 SVG(尖头船,朝北)
const SHIP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64"><path fill="#fff" d="M12 1 L16 7 L16 20 L12 23 L8 20 L8 7 Z M12 4 L14 8 L14 19 L12 21 L10 19 L10 8 Z"/></svg>`
const SHIP_ICON = {
  url: `data:image/svg+xml;base64,${btoa(SHIP_SVG)}`,
  width: 64,
  height: 64,
  mask: true,
}

export function buildShipLayers({
  ships, selected, colorBy, visibleTypes, visibleCountries, onClick,
  zoom = null, bounds = null,
  compact = typeof window !== 'undefined' ? window.innerWidth <= 560 : false,
}) {
  const layers = []
  const ports = portMarkerData(zoom, bounds)
  const labels = portLabelData(zoom, bounds, compact)

  // 港口标记(tooltip 给出完整名称;标签单独做碰撞避让)
  layers.push(
    new ScatterplotLayer({
      id: 'ports',
      data: ports,
      pickable: true,
      getPosition: (d) => d.coord,
      getRadius: 30000,
      radiusUnits: 'meters',
      radiusMinPixels: 5,
      radiusMaxPixels: 10,
      getFillColor: [255, 200, 60, 220],
      stroked: true,
      getLineColor: [255, 255, 255, 180],
      lineWidthMinPixels: 1.5,
    }),
    new TextLayer({
      id: 'port-labels',
      data: labels,
      pickable: true,
      getPosition: (d) => d.coord,
      getText: (d) => `⚓ ${d.label}`,
      getSize: 13,
      getColor: [255, 215, 100, 235],
      getPixelOffset: [0, -18],
      background: true,
      getBackgroundColor: [10, 14, 26, 180],
      backgroundPadding: [5, 3],
      characterSet: 'auto',
      fontFamily: 'system-ui, sans-serif',
    })
  )

  if (!ships.length) return layers

  // 过滤
  const visible = ships.filter((s) => {
    if (!s.coord) return false
    if (visibleTypes && visibleTypes[s.type] === false) return false
    if (visibleCountries && visibleCountries.size && !visibleCountries.has(s.country)) return false
    return true
  })

  const colorFn = (s) => {
    if (colorBy === 'country') return shipCountryColor(s.country)
    if (colorBy === 'speed') return shipSpeedColor(s.speedKnots || 0)
    return SHIP_TYPE_COLORS[s.type] || SHIP_TYPE_COLORS.other
  }

  // 船舶图标
  layers.push(
    new IconLayer({
      id: 'ships',
      data: visible,
      pickable: true,
      getIcon: () => SHIP_ICON,
      getPosition: (d) => d.coord,
      // 颜色 = 着色模式;尺寸提供第二编码通道:
      //   按航速着色时,尺寸同步表示航速(越快越大);其余模式尺寸表示船型(见 SHIP_TYPE_SIZES)
      getSize: (d) => {
        if (d.id === selected?.id) return 34
        if (colorBy === 'speed') {
          const knots = Math.max(0, Number(d.speedKnots) || 0)
          return 14 + Math.min(6, Math.round(knots / 4)) * 2
        }
        return SHIP_TYPE_SIZES[d.type] || SHIP_TYPE_SIZES.other
      },
      sizeUnits: 'pixels',
      getColor: (d) => (d.id === selected?.id ? [255, 255, 255, 255] : [...colorFn(d), 235]),
      getAngle: (d) => -(d.bearing || 0),
      billboard: false,
      onClick,
      updateTriggers: {
        getColor: [colorBy, selected?.id],
        getSize: [colorBy, selected?.id],
        getPosition: [],
      },
    })
  )

  // 选中船高亮环
  if (selected) {
    layers.push(
      new ScatterplotLayer({
        id: 'ship-highlight',
        data: [selected],
        getPosition: (d) => d.coord,
        getRadius: 40000,
        radiusUnits: 'meters',
        radiusMinPixels: 14,
        radiusMaxPixels: 22,
        stroked: true,
        filled: false,
        getLineColor: [255, 255, 255, 200],
        lineWidthMinPixels: 2,
      }),
      new TextLayer({
        id: 'ship-label',
        data: [selected],
        getPosition: (d) => d.coord,
        getText: (d) => d.name,
        getSize: 14,
        getColor: [255, 255, 255, 240],
        getPixelOffset: [0, -26],
        background: true,
        getBackgroundColor: [10, 14, 26, 190],
        backgroundPadding: [6, 3],
        characterSet: 'auto',
        fontFamily: 'system-ui, sans-serif',
      })
    )
  }

  return layers
}
