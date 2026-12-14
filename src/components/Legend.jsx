import { useState } from 'react'
import { TY_CATS, AGENCY_COLORS, AGENCY_NAMES, HEAT_COLORS } from '../utils/scales.js'
import { GROUP_COLORS, GROUP_LABELS } from '../layers/satelliteGroups.js'
import { SHIP_TYPE_COLORS, SHIP_TYPE_LABELS, SHIP_SPEED_STOPS, shipSpeedColor } from '../data/shipData.js'
import { useHeatmapLayerState } from './ui/hooks.js'
import { COPY } from '../copy.js'
import './ui/gp-ui.css'

const MAG_ITEMS = [
  ['M<3', [46, 204, 113]], ['M3-4', [241, 196, 15]], ['M4-5', [230, 126, 34]],
  ['M5-6', [231, 76, 60]], ['M6-7', [192, 43, 96]], ['M7+', [155, 29, 184]],
]
const DEPTH_ITEMS = [
  ['<10km', [255, 90, 70]], ['<30', [255, 160, 60]], ['<70', [255, 220, 80]],
  ['<150', [110, 200, 120]], ['<300', [70, 150, 220]], ['300+', [120, 90, 220]],
]
const ALT_ITEMS = [
  ['地面', [150, 155, 170]], ['低空', [255, 207, 77]], ['3km', [124, 224, 122]],
  ['6km', [77, 163, 255]], ['9km', [143, 107, 255]], ['12km+', [210, 77, 255]],
]

const SAT_ITEMS = Object.entries(GROUP_LABELS).map(([key, label]) => [label, GROUP_COLORS[key]])

// 热力图密度色阶：与 quakeLayers 的 HeatmapLayer 共用 HEAT_COLORS（去掉 alpha 后作图例色块）
const HEAT_LABELS = ['稀疏', '较疏', '适中', '较密', '密集']
const HEAT_ITEMS = HEAT_LABELS.map((label, i) => [label, HEAT_COLORS[i + 1].slice(0, 3)])
// 航速色阶：与 shipLayers 的 colorFn 共用 SHIP_SPEED_STOPS / shipSpeedColor
const SPEED_ITEMS = SHIP_SPEED_STOPS.map((knots, i) => [
  i === SHIP_SPEED_STOPS.length - 1 ? `${knots}+ 节` : `${knots} 节`,
  shipSpeedColor(knots),
])

const LEGEND_BODY_ID = 'gp-legend-body'

// 一组条目：色块 + 文字。色块统一走内联数据色（本文件不碰配色），
// 文字单独包一层，条目的列宽与对齐由 CSS 决定。
function LegendItems({ items, swatch }) {
  return (
    <div className="legend-items">
      {items.map(([label, color]) => (
        <span key={label} className="legend-item">
          <i className={swatch === 'dash' ? 'dash' : undefined} style={{ background: `rgb(${color.join(',')})` }} />
          <span className="legend-label">{label}</span>
        </span>
      ))}
    </div>
  )
}

export default function Legend({ mode, colorBy, heatmap = false, shipColorBy = null, heatmapState = null }) {
  // shipColorBy 由 App 单独传入；直接渲染 Legend 时也可复用 colorBy（船舶测试/文档）
  const shipMode = shipColorBy || (mode === 'ship' ? colorBy : null) || 'type'
  const liveHeatmapState = useHeatmapLayerState()
  const heatState = heatmapState || liveHeatmapState
  // 手机上默认折叠,桌面默认展开
  const [open, setOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth > 860))

  // 标题只渲染一次(唯一 h2,landmark 由它命名);各模式只负责条目与说明
  let title = '台风等级'
  // 台风：等级（圆点）与预报机构（虚线）分成两组，视觉上不混成一片
  let groups = [
    { items: Object.values(TY_CATS).map((c) => [c.label, c.color]) },
    { items: Object.entries(AGENCY_COLORS).map(([a, c]) => [AGENCY_NAMES[a] || a, c]), swatch: 'dash' },
  ]
  let note = '实线 = 已观测路径 · 虚线 = 预报 · 黄/橙/红圈 = 7/10/12 级风圈'

  if (mode === 'quake') {
    if (heatmap && heatState === 'failed') {
      // 热力 chunk 加载失败时地图回退散点:图例必须同步回退,并与当前 colorBy 口径一致
      title = colorBy === 'depth' ? '震源深度（热力回退）' : '震级（热力回退）'
      groups = [{ items: colorBy === 'depth' ? DEPTH_ITEMS : MAG_ITEMS }]
      note = colorBy === 'depth' ? COPY.common.heatmap.fallbackNoteDepth : COPY.common.heatmap.fallbackNote
    } else if (heatmap) {
      title = '地震热力'
      groups = [{ items: HEAT_ITEMS }]
      note = '颜色越暖表示震中越密集（按震级加权）· 热力图模式下不显示扩散圈'
      if (heatState === 'loading' || heatState === 'idle') {
        note += ` · ${COPY.common.heatmap.loadingNote}`
      }
    } else {
      title = colorBy === 'depth' ? '震源深度' : '震级'
      groups = [{ items: colorBy === 'depth' ? DEPTH_ITEMS : MAG_ITEMS }]
      note = colorBy === 'depth'
        ? '圆圈大小 = 震级 · 白色外圈 = 震源深度 ≥70 km · 扩散圈 = 24h 内 M4.5+'
        : '圆圈大小 = 震级 · 扩散圈 = 24h 内 M4.5+'
    }
  } else if (mode === 'flight') {
    title = '飞行高度'
    groups = [{ items: ALT_ITEMS }]
    note = '颜色与图标大小均表示高度（越高越大）· 机头朝向 = 航向 · 虚线圈 = 数据覆盖范围（463km）· 点击飞机显示航路'
  } else if (mode === 'satellite') {
    title = '卫星类型'
    groups = [{ items: SAT_ITEMS }]
    note = '颜色/大小按星座分组（空间站最大、星链最小）· 3D 地球可拖拽/缩放/旋转 · 点击卫星查看档案'
  } else if (mode === 'ship') {
    if (shipMode === 'country') {
      // 国籍按名称哈希着色，没有固定色块可列：只说明编码规则
      title = '国籍着色'
      groups = []
      note = '同一国家同色（按国家名称哈希配色）· 图标大小 = 船型 · 船头朝向 = 航向 · 点击船查看档案'
    } else if (shipMode === 'speed') {
      title = '航速（节）'
      groups = [{ items: SPEED_ITEMS }]
      note = '图标大小 = 航速（越快越大）· 船头朝向 = 航向 · ⚓ 黄色圆点 = 港口 · 点击船查看档案'
    } else {
      title = '船型'
      groups = [{ items: Object.entries(SHIP_TYPE_LABELS).map(([k, l]) => [l, SHIP_TYPE_COLORS[k]]) }]
      note = '图标大小 = 船型（集装箱最大、拖船最小）· 船头朝向 = 航向 · ⚓ 黄色圆点 = 港口 · 点击船查看档案'
    }
  }

  return (
    <section className="legend" aria-labelledby="legend-title" data-collapsed={open ? undefined : 'true'}>
      {/* 标题常驻（收起态也在，landmark 的名称不会指向被隐藏的元素）；
          显式开关:原来手机端点任意位置都能收起,键盘与读屏无法操作 */}
      <div className="legend-head">
        <h2 id="legend-title" className="legend-title">{title}</h2>
        <button
          type="button"
          className="gp-legend-toggle gp-btn-reset gp-focusable"
          aria-expanded={open}
          aria-controls={LEGEND_BODY_ID}
          aria-label={open ? '收起图例' : '展开图例'}
          onClick={() => setOpen((v) => !v)}
        >
          <svg
            className="gp-icon gp-icon-sm gp-legend-chevron"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <path d="M4 10l4-4 4 4" />
          </svg>
        </button>
      </div>
      {/* key=mode：切换模块时正文重挂载，条目淡入一次（装饰性动效，reduced-motion 下关闭） */}
      <div id={LEGEND_BODY_ID} className="legend-body" key={mode} hidden={!open}>
        {groups.map((group, i) => (
          <LegendItems key={i} items={group.items} swatch={group.swatch} />
        ))}
        <p className="legend-note">{note}</p>
      </div>
    </section>
  )
}
