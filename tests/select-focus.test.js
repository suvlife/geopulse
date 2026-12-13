// 「点击选中 → 自动显示信息 + 以它为中心」的规则与接线回归。
//   1) 纯函数（src/layers/selectFocus.js）：目标 / 缩放 / 轻量平移 / 地球视角；
//   2) 源码守卫：五个面板的详情区与 revealKey、App 的居中接线、卫星地球的过渡方式。
// 真实浏览器里的行为另由 puppeteer 对着构建产物实测（见报告）。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  FOCUS_FLY_MS,
  FOCUS_PAN_MS,
  FOCUS_MIN_ZOOM,
  NEAR_CENTER_RATIO,
  GLOBE_MAX_LATITUDE,
  isValidCoord,
  wrapLon,
  lonDelta,
  centerOffsetDeg,
  isInBounds,
  spanDegAtZoom,
  planMapFocus,
  globeZoomForAltitude,
  globeZoomAdjust,
  planGlobeFocus,
} from '../src/layers/selectFocus.js'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

describe('基础几何', () => {
  it('坐标校验拒绝脏输入', () => {
    expect(isValidCoord([120, 24])).toBe(true)
    expect(isValidCoord([120])).toBe(false)
    expect(isValidCoord([Number.NaN, 24])).toBe(false)
    expect(isValidCoord(null)).toBe(false)
    expect(isValidCoord('120,24')).toBe(false)
  })

  it('经度归一与最短经度差', () => {
    expect(wrapLon(190)).toBe(-170)
    expect(wrapLon(-190)).toBe(170)
    expect(wrapLon(180)).toBe(-180)
    expect(lonDelta(175, -175)).toBe(-10)
    expect(lonDelta(-175, 175)).toBe(10)
  })

  it('中心偏移按 cos(纬度) 折算经度', () => {
    expect(centerOffsetDeg([120, 0], [120, 0])).toBe(0)
    expect(centerOffsetDeg([121, 0], [120, 0])).toBeCloseTo(1, 6)
    expect(centerOffsetDeg([120, 60], [121, 60])).toBeCloseTo(0.5, 6)
    expect(centerOffsetDeg([120, 0], null)).toBe(Infinity)
  })

  it('视口判定支持跨 180° 与未归一化的经度', () => {
    expect(isInBounds([120, 24], [100, 10, 140, 40])).toBe(true)
    expect(isInBounds([160, 24], [100, 10, 140, 40])).toBe(false)
    expect(isInBounds([170, 10], [160, 0, -160, 20])).toBe(true)
    expect(isInBounds([-170, 10], [160, 0, -160, 20])).toBe(true)
    expect(isInBounds([120, 24], null)).toBe(false)
    expect(isInBounds([120, 24], [100, 10, Number.NaN, 40])).toBe(false)
  })

  it('一屏经度跨度随 zoom 指数缩小', () => {
    expect(spanDegAtZoom(0)).toBe(360)
    expect(spanDegAtZoom(2)).toBe(90)
    expect(spanDegAtZoom(Number.NaN)).toBe(360)
  })
})

describe('planMapFocus（地图居中与缩放规则）', () => {
  const bounds = [100, 10, 140, 40]

  it('没有有效坐标就不动镜头', () => {
    expect(planMapFocus({ mode: 'quake', coord: null, zoom: 4, center: [120, 24] })).toBeNull()
    expect(planMapFocus({})).toBeNull()
  })

  it('目标永远以它为中心（经度归一到 [-180, 180)）', () => {
    const plan = planMapFocus({ mode: 'quake', coord: [190, 24], zoom: 4, center: [120, 24], bounds })
    expect(plan.center).toEqual([-170, 24])
    expect(plan.kind).toBe('fly')
  })

  it('保持用户当前视野：当前 zoom 已够用时绝不改动', () => {
    for (const mode of ['typhoon', 'quake', 'flight', 'ship']) {
      const plan = planMapFocus({ mode, coord: [120, 24], zoom: 12, center: [0, 0], bounds })
      expect(plan.zoom, mode).toBe(12)
    }
  })

  it('低于模块最小可读 zoom 时只放大到最小可读值', () => {
    expect(planMapFocus({ mode: 'quake', coord: [120, 24], zoom: 2, center: [0, 0], bounds }).zoom)
      .toBe(FOCUS_MIN_ZOOM.quake)
    expect(planMapFocus({ mode: 'flight', coord: [120, 24], zoom: 2, center: [0, 0], bounds }).zoom)
      .toBe(FOCUS_MIN_ZOOM.flight)
    expect(planMapFocus({ mode: 'ship', coord: [120, 24], zoom: 2, center: [0, 0], bounds }).zoom)
      .toBe(FOCUS_MIN_ZOOM.ship)
    expect(planMapFocus({ mode: 'typhoon', coord: [120, 24], zoom: 2, center: [0, 0], bounds }).zoom)
      .toBe(FOCUS_MIN_ZOOM.typhoon)
  })

  it('缩放被地图自身的 min / max 夹住', () => {
    expect(planMapFocus({ mode: 'ship', coord: [120, 24], zoom: 2, center: [0, 0], bounds, maxZoom: 6 }).zoom)
      .toBe(6)
    expect(planMapFocus({ mode: 'quake', coord: [120, 24], zoom: 0.2, center: [0, 0], bounds, minZoom: 3 }).zoom)
      .toBe(FOCUS_MIN_ZOOM.quake)
  })

  it('未知模块不强制放大', () => {
    expect(planMapFocus({ mode: 'nope', coord: [120, 24], zoom: 2, center: [0, 0], bounds }).zoom).toBe(2)
  })

  it('目标已在视口内且离中心很近 → 只做轻量平移', () => {
    const plan = planMapFocus({ mode: 'ship', coord: [120, 24], zoom: 8, center: [120.05, 24.02], bounds })
    expect(plan.inView).toBe(true)
    expect(plan.kind).toBe('pan')
    expect(plan.zoom).toBe(8)
  })

  it('在视口内但离中心远 → 仍然完整飞过去', () => {
    const plan = planMapFocus({ mode: 'ship', coord: [130, 30], zoom: 8, center: [120, 24], bounds })
    expect(plan.inView).toBe(true)
    expect(plan.kind).toBe('fly')
  })

  it('视口外的目标一律按飞处理；缺视口时不猜', () => {
    expect(planMapFocus({ mode: 'quake', coord: [10, 24], zoom: 5, center: [120, 24], bounds }).kind).toBe('fly')
    expect(planMapFocus({ mode: 'quake', coord: [120, 24], zoom: 5, center: [120, 24] }).kind).toBe('fly')
  })

  it('跨 180° 的视口里目标仍算在视口内', () => {
    const plan = planMapFocus({
      mode: 'quake',
      coord: [-170, 10],
      zoom: 5,
      center: [175, 10],
      bounds: [160, 0, -160, 20],
    })
    expect(plan.inView).toBe(true)
  })

  it('动画时长落在 600–900ms 区间', () => {
    for (const ms of [FOCUS_FLY_MS, FOCUS_PAN_MS]) {
      expect(ms).toBeGreaterThanOrEqual(600)
      expect(ms).toBeLessThanOrEqual(900)
    }
    expect(NEAR_CENTER_RATIO).toBeGreaterThan(0)
    expect(NEAR_CENTER_RATIO).toBeLessThan(1)
  })
})

describe('planGlobeFocus（3D 地球居中规则）', () => {
  it('按轨道高度分档：LEO / MEO / GEO', () => {
    expect(globeZoomForAltitude(420000)).toBe(1.6)
    expect(globeZoomForAltitude(20000000)).toBe(1.0)
    expect(globeZoomForAltitude(35786000)).toBe(0.6)
    expect(globeZoomForAltitude(null)).toBe(1.6)
  })

  it('赤道上的目标保持既有缩放', () => {
    const plan = planGlobeFocus({ lon: 116.4, lat: 0, alt: 420000 })
    expect(plan.zoom).toBeCloseTo(1.6, 6)
    expect(plan.clamped).toBe(false)
  })

  it('纬度带来的比例变化被补回 zoom：不同纬度看起来一样大', () => {
    const base = globeZoomAdjust(0)
    for (const lat of [-70, -30, 0, 25, 60, 80]) {
      const plan = planGlobeFocus({ lon: 10, lat, alt: 420000 })
      // deck.gl GlobeViewport 的实际比例 = 2^(zoom - zoomAdjust(lat))
      expect(plan.zoom - globeZoomAdjust(plan.latitude)).toBeCloseTo(1.6 - base, 9)
    }
  })

  it('纬度夹到 GlobeView 上限并如实标记', () => {
    const plan = planGlobeFocus({ lon: 10, lat: 89.5, alt: 420000 })
    expect(plan.latitude).toBe(GLOBE_MAX_LATITUDE)
    expect(plan.clamped).toBe(true)
    expect(planGlobeFocus({ lon: 10, lat: -89.5, alt: 420000 }).latitude).toBe(-GLOBE_MAX_LATITUDE)
  })

  it('经度归一，脏输入返回 null', () => {
    expect(planGlobeFocus({ lon: 190, lat: 20, alt: 420000 }).longitude).toBe(-170)
    expect(planGlobeFocus({ lon: null, lat: 20 })).toBeNull()
    expect(planGlobeFocus({})).toBeNull()
  })
})

describe('接线守卫：详情自动展示', () => {
  const PANELS = [
    'src/components/QuakePanel.jsx',
    'src/components/FlightPanel.jsx',
    'src/components/ShipPanel.jsx',
    'src/components/SatellitePanel.jsx',
    'src/components/TyphoonPanel.jsx',
  ]

  it.each(PANELS)('%s 标出详情区并把 revealKey 交给 PanelFrame', (file) => {
    const src = read(`../${file}`)
    expect(src, '详情区必须带 data-gp-detail').toMatch(/data-gp-detail/)
    expect(src, 'PanelFrame 必须收到 revealKey').toMatch(/revealKey=\{revealKey\}/)
  })

  it('详情区标记不破坏既有 class 顺序（脚本与测试依赖 class 在前）', () => {
    for (const file of PANELS) {
      const src = read(`../${file}`)
      const hit = src.match(/<div className="(?:detail-card|stat-grid)"[^>]*data-gp-detail/)
      expect(hit, file).toBeTruthy()
    }
  })

  it('PanelFrame 在选中后把详情区滚进面板的可视范围', () => {
    const src = read('../src/components/ui/PanelFrame.jsx')
    expect(src).toMatch(/\[data-gp-detail\]/)
    expect(src).toMatch(/scrollTop/)
    expect(src).toMatch(/\[\s*revealKey,\s*open\s*\]/)
    // 面板收起时不滚动，展开后（open 变化）才滚
    expect(src).toMatch(/if \(revealKey == null \|\| !open\) return/)
  })

  it('详情区在异步内容到达后仍保持可见（短时持续校正，用户一操作就放手）', () => {
    const src = read('../src/components/ui/PanelFrame.jsx')
    // 照片 / 航线异步到达会让卡片变高，浏览器的滚动锚定会把面板滚过详情
    expect(src).toMatch(/ResizeObserver/)
    expect(src).toMatch(/REVEAL_GUARD_MS/)
    expect(src).toMatch(/addEventListener\('wheel', stop/)
    expect(src).toMatch(/addEventListener\('pointerdown', stop/)
    expect(src).toMatch(/removeEventListener\('wheel', stop/)
  })

  it('App 把同一个选中令牌交给五个面板与卫星地球', () => {
    const src = read('../src/App.jsx')
    expect(src.match(/revealKey=\{revealToken\}/g)).toHaveLength(5)
    expect(src).toMatch(/focusNonce=\{satFocusNonce\}/)
  })
})

describe('接线守卫：居中', () => {
  const app = read('../src/App.jsx')

  it('五个模块的选中回调都走统一的居中请求', () => {
    for (const mode of ['quake', 'flight', 'ship', 'typhoon']) {
      expect(app, mode).toContain(`requestMapFocus({ mode: '${mode}', coord:`)
    }
    // 卫星不是 MapLibre 地图：走 focusNonce，由 SatelliteGlobe 转地球
    expect(app).toMatch(/setSatFocusNonce\(\(n\) => n \+ 1\)/)
  })

  it('每次选中都会让详情区重新可见', () => {
    const bumps = app.match(/bumpReveal\(\)/g) || []
    expect(bumps.length).toBeGreaterThanOrEqual(5)
  })

  it('播报里带上「已居中」', () => {
    expect(app.match(/，已居中/g)?.length || 0).toBeGreaterThanOrEqual(5)
  })

  it('居中用实测内边距，并把目标放在可视区域中间', () => {
    expect(app).toMatch(/padding: \{ top: insets\.top, bottom: insets\.bottom, left: insets\.left, right: insets\.right \}/)
    expect(app).toMatch(/planMapFocus\(/)
  })

  it('用户手势进行中不抢镜头（排队到手势结束）', () => {
    expect(app).toMatch(/gestureRef/)
    expect(app).toMatch(/'dragstart', 'zoomstart', 'rotatestart', 'pitchstart'/)
    expect(app).toMatch(/'dragend', 'zoomend', 'rotateend', 'pitchend'/)
  })

  it('卫星地球用 FlyToInterpolator 过渡，且不会重建 Deck', () => {
    const src = read('../src/components/SatelliteGlobe.jsx')
    expect(src).toMatch(/FlyToInterpolator/)
    expect(src).toMatch(/planGlobeFocus/)
    expect(src).toMatch(/flyDuration\(FOCUS_FLY_MS, reduceMotionRef\.current\)/)
    // Deck 只在挂载时建一次：依赖数组里不能出现 onClick / selected
    const mount = src.match(/new Deck\(\{[\s\S]*?\}, \[([^\]]*)\]\)/)
    expect(mount, '找不到 Deck 初始化 effect').toBeTruthy()
    expect(mount[1]).not.toMatch(/onClick|selected/)
    // 视角过渡只在选中动作时触发
    expect(src).toMatch(/\[\s*selected\?\.id,\s*focusNonce\s*\]/)
    // 卫星点最小 1.5px 且在移动：点选半径为 0 时点击会点空（实测 4 次里 2 次）
    expect(src).toMatch(/pickingRadius: 6/)
  })

  it('台风预报点也可点选居中', () => {
    const src = read('../src/layers/typhoonLayers.js')
    expect(src).toMatch(/onClickForecast/)
    expect(src).toMatch(/onClick: onClickForecast \|\| undefined/)
  })

  it('台风 fitBounds 用 absolutePadding，避免与 transform 已有内边距叠加而静默失效', () => {
    // 选中居中时 flyTo 已把实测内边距写进 transform；fitBounds 默认会把选项 padding
    // 与 transform padding 相加（移动端抽屉翻倍后超出画布 → cameraForBounds 返回 undefined）
    expect(app).toMatch(/absolutePadding: true/)
  })
})
