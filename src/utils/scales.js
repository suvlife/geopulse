// 颜色与尺寸映射

// 震级 → 颜色（绿 → 黄 → 橙 → 红 → 深红）
export function magColor(m) {
  if (m < 3) return [46, 204, 113]
  if (m < 4) return [241, 196, 15]
  if (m < 5) return [230, 126, 34]
  if (m < 6) return [231, 76, 60]
  if (m < 7) return [192, 43, 96]
  return [155, 29, 184]
}

// 震源深度 → 颜色（浅=暖，深=冷）
export function depthColor(d) {
  if (d < 10) return [255, 90, 70]
  if (d < 30) return [255, 160, 60]
  if (d < 70) return [255, 220, 80]
  if (d < 150) return [110, 200, 120]
  if (d < 300) return [70, 150, 220]
  return [120, 90, 220]
}

export function magRadius(m) {
  return Math.max(3, Math.pow(2, m) * 0.35)
}

// 地震热力密度色阶（含 alpha）：quakeLayers 的 HeatmapLayer 与 Legend 共用同一来源。
// 放在这里而不是 quakeLayers.js：Legend 不能 import 任何依赖 deck.gl 的模块。
export const HEAT_COLORS = [
  [8, 48, 107, 0],
  [33, 113, 181, 90],
  [66, 190, 190, 140],
  [255, 216, 74, 180],
  [255, 128, 60, 220],
  [231, 60, 60, 255],
]

// 台风等级
export const TY_CATS = {
  TD: { label: '热带低压', color: [98, 176, 245], wind: '10.8-17.1 m/s' },
  TS: { label: '热带风暴', color: [70, 220, 170], wind: '17.2-24.4 m/s' },
  STS: { label: '强热带风暴', color: [255, 216, 74], wind: '24.5-32.6 m/s' },
  TY: { label: '台风', color: [255, 158, 61], wind: '32.7-41.4 m/s' },
  STY: { label: '强台风', color: [255, 92, 92], wind: '41.5-50.9 m/s' },
  SuperTY: { label: '超强台风', color: [217, 83, 217], wind: '≥51.0 m/s' },
}

export function windToCat(w) {
  if (w < 17.2) return 'TD'
  if (w < 24.5) return 'TS'
  if (w < 32.7) return 'STS'
  if (w < 41.5) return 'TY'
  if (w < 51.0) return 'STY'
  return 'SuperTY'
}

export function catColor(cat) {
  return (TY_CATS[cat] || TY_CATS.TD).color
}

export const AGENCY_COLORS = {
  CMA: [255, 99, 99],
  JMA: [99, 178, 255],
  JTWC: [140, 235, 140],
  HKO: [255, 190, 90],
  KMA: [200, 140, 255],
  CWA: [110, 220, 220],
  ECMWF: [150, 120, 255],
}

export const AGENCY_NAMES = {
  CMA: '中央气象台',
  JMA: '日本气象厅',
  JTWC: '美国 JTWC',
  HKO: '香港天文台',
  KMA: '韩国气象厅',
  CWA: '台湾气象署',
  ECMWF: '欧洲 ECMWF',
}

// 飞行高度 → 颜色(米):低空暖色 → 高空冷色,类 FR24
export const ALT_STOPS = [
  [0, [255, 207, 77]],
  [3000, [124, 224, 122]],
  [6000, [77, 163, 255]],
  [9000, [143, 107, 255]],
  [12000, [210, 77, 255]],
]

// 飞行高度的第二编码通道:图标像素尺寸随高度增加。
// 颜色之外再用大小表达,色觉障碍用户也能区分高度层级。
export const ALT_SIZE_STOPS = [
  [0, 20], [3000, 22], [6000, 25], [9000, 28], [12000, 31],
]

export function altSize(m) {
  if (m == null) return 16 // 地面/未知
  if (m <= ALT_SIZE_STOPS[0][0]) return ALT_SIZE_STOPS[0][1]
  for (let i = 1; i < ALT_SIZE_STOPS.length; i++) {
    const [a, sa] = ALT_SIZE_STOPS[i - 1]
    const [b, sb] = ALT_SIZE_STOPS[i]
    if (m <= b) {
      const t = (m - a) / (b - a)
      return Math.round(sa + (sb - sa) * t)
    }
  }
  return ALT_SIZE_STOPS[ALT_SIZE_STOPS.length - 1][1]
}

export function altColor(m) {
  if (m == null) return [150, 155, 170] // 地面/未知
  if (m <= ALT_STOPS[0][0]) return ALT_STOPS[0][1]
  for (let i = 1; i < ALT_STOPS.length; i++) {
    const [a, ca] = ALT_STOPS[i - 1]
    const [b, cb] = ALT_STOPS[i]
    if (m <= b) {
      const t = (m - a) / (b - a)
      return ca.map((v, j) => Math.round(v + (cb[j] - v) * t))
    }
  }
  return ALT_STOPS[ALT_STOPS.length - 1][1]
}
