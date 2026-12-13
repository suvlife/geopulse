// 「点击选中 → 以它为中心」的纯规则层：不依赖 DOM / MapLibre / deck.gl，便于单测与回归。
//
// 地图（MapLibre）规则：
//   1. 目标永远落在「可视地图区域」的中间（调用方把实测 padding 交给 flyTo）；
//   2. 缩放保持用户当前视野：zoom = max(当前 zoom, 模块最小可读 zoom)，绝不把用户拉远；
//   3. 目标已经在视口内且离中心很近 → 只做轻量平移（短时长），否则走完整 flyTo；
//   4. 动画时长由调用方经 flyDuration() 处理（减少动态效果 → 0）。
//
// 地球（deck.gl _GlobeView）规则：
//   1. 经度取最短路径（deck 的 shortestPathFrom 处理），纬度夹到 GlobeView 的上限；
//   2. 缩放按轨道高度分档，让整条轨道椭圆可见；
//   3. GlobeView 的实际比例是 2^(zoom - zoomAdjust(lat))，纬度越高越“放大”，
//      所以把目标纬度带来的比例变化补回 zoom，高纬卫星才能既居中又看得全。
export const FOCUS_FLY_MS = 800
export const FOCUS_PAN_MS = 600
// 各模块「最小可读 zoom」：低于它就看不出目标（飞机剪影 / 船形 / 震源圆点 / 路径点）
export const FOCUS_MIN_ZOOM = Object.freeze({
  typhoon: 5,
  quake: 5.5,
  flight: 6.5,
  satellite: 1.6,
  ship: 8,
})
// 目标离中心多近才算「已经在中间附近」（相对当前 zoom 下一屏经度跨度的比例）
export const NEAR_CENTER_RATIO = 0.15
// deck.gl GlobeView 的纬度上限（Web Mercator MAX_LATITUDE）
export const GLOBE_MAX_LATITUDE = 85.051129
const DEG = Math.PI / 180
export function isValidCoord(coord) {
  return Array.isArray(coord)
    && coord.length >= 2
    && Number.isFinite(coord[0])
    && Number.isFinite(coord[1])
}
/** 经度归一到 [-180, 180) */
export function wrapLon(lon) {
  if (!Number.isFinite(lon)) return 0
  return ((lon + 180) % 360 + 360) % 360 - 180
}
/** a → b 的最短经度差（跨 180° 时不会绕远路） */
export function lonDelta(a, b) {
  let d = a - b
  while (d > 180) d -= 360
  while (d < -180) d += 360
  return d
}
/** 目标离当前中心有多远（度；经度按 cos(纬度) 折算，近似屏幕距离） */
export function centerOffsetDeg(coord, center) {
  if (!isValidCoord(coord) || !isValidCoord(center)) return Infinity
  const lat = (coord[1] + center[1]) / 2
  const dx = lonDelta(coord[0], center[0]) * Math.cos(lat * DEG)
  const dy = coord[1] - center[1]
  return Math.hypot(dx, dy)
}
/**
 * 目标是否落在给定视口内。bounds = [west, south, east, north]；
 * west > east 表示跨 180°。经度同时按 ±360 试一次，兼容未归一化的视口。
 */
export function isInBounds(coord, bounds) {
  if (!isValidCoord(coord) || !Array.isArray(bounds) || bounds.length < 4) return false
  const [w, s, e, n] = bounds
  if (![w, s, e, n].every(Number.isFinite)) return false
  const lat = coord[1]
  if (lat < Math.min(s, n) || lat > Math.max(s, n)) return false
  const inLon = (lon) => (w <= e ? lon >= w && lon <= e : lon >= w || lon <= e)
  const lon = coord[0]
  return inLon(lon) || inLon(lon + 360) || inLon(lon - 360)
}
/** 当前 zoom 下「一屏」的粗略经度跨度（度），用来判断目标是否已经在中心附近 */
export function spanDegAtZoom(zoom) {
  if (!Number.isFinite(zoom)) return 360
  return 360 / Math.pow(2, zoom)
}
/**
 * 选中目标后的镜头方案。
 * @param {object} input
 * @param {string} input.mode      模块 id（决定最小可读 zoom）
 * @param {number[]} input.coord   目标 [经度, 纬度]
 * @param {number} input.zoom      当前 zoom
 * @param {number[]} input.center  当前中心 [经度, 纬度]
 * @param {number[]} [input.bounds] 可视区域 [west, south, east, north]（缺省 → 一律按 fly 处理）
 * @returns {{center:number[], zoom:number, kind:'fly'|'pan', offsetDeg:number, inView:boolean}|null}
 */
export function planMapFocus({
  mode = null,
  coord = null,
  zoom = 0,
  center = null,
  bounds = null,
  minZoom = 1,
  maxZoom = 22,
} = {}) {
  if (!isValidCoord(coord)) return null
  const current = Number.isFinite(zoom) ? zoom : 0
  const floor = Number.isFinite(FOCUS_MIN_ZOOM[mode]) ? FOCUS_MIN_ZOOM[mode] : 0
  const lo = Number.isFinite(minZoom) ? minZoom : 0
  const hi = Number.isFinite(maxZoom) ? maxZoom : 22
  // 保持用户视野：只在低于最小可读 zoom 时放大，绝不拉远
  const nextZoom = Math.min(hi, Math.max(lo, current, floor))
  const offsetDeg = centerOffsetDeg(coord, center)
  const inView = isInBounds(coord, bounds)
  const near = Number.isFinite(offsetDeg)
    && offsetDeg <= spanDegAtZoom(nextZoom) * NEAR_CENTER_RATIO
  return {
    center: [wrapLon(coord[0]), coord[1]],
    zoom: nextZoom,
    kind: inView && near ? 'pan' : 'fly',
    offsetDeg,
    inView,
  }
}
/** 按轨道高度选缩放：让整条轨道椭圆可见（近视角下大圆看起来像切线） */
export function globeZoomForAltitude(altMeters) {
  const altKm = Number.isFinite(altMeters) ? altMeters / 1000 : NaN
  if (!Number.isFinite(altKm)) return 1.6
  if (altKm < 2000) return 1.6 // LEO
  if (altKm < 30000) return 1.0 // MEO
  return 0.6 // GEO
}
/**
 * 与 deck.gl GlobeViewport 的 zoomAdjust 同式：
 * 实际比例 = 2^(zoom - zoomAdjust(latitude))，纬度越高越“放大”。
 */
export function globeZoomAdjust(latitude) {
  if (!Number.isFinite(latitude)) return 0
  const scaleAdjust = Math.PI * Math.cos(latitude * DEG)
  return Math.log2(Math.max(scaleAdjust, 1e-9))
}
/**
 * 选中卫星后的地球视角方案。
 * @returns {{longitude:number, latitude:number, zoom:number, clamped:boolean, baseZoom:number}|null}
 */
export function planGlobeFocus({ lon = null, lat = null, alt = null } = {}) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null
  const latitude = Math.max(-GLOBE_MAX_LATITUDE, Math.min(GLOBE_MAX_LATITUDE, lat))
  const baseZoom = globeZoomForAltitude(alt)
  // 把纬度带来的比例变化补回去：赤道视角与高纬视角看起来一样大
  const zoom = baseZoom - globeZoomAdjust(0) + globeZoomAdjust(latitude)
  return {
    longitude: wrapLon(lon),
    latitude,
    zoom,
    clamped: latitude !== lat,
    baseZoom,
  }
}
