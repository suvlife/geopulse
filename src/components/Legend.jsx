import { useState } from 'react'
import { TY_CATS, AGENCY_COLORS, AGENCY_NAMES } from '../utils/scales.js'
import { GROUP_COLORS, GROUP_LABELS } from '../layers/satelliteGroups.js'
import { SHIP_TYPE_COLORS, SHIP_TYPE_LABELS } from '../data/shipData.js'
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

const LEGEND_BODY_ID = 'gp-legend-body'

function LegendItems({ items }) {
  return (
    <div className="legend-items">
      {items.map(([label, c]) => (
        <span key={label} className="legend-item">
          <i style={{ background: `rgb(${c.join(',')})` }} />{label}
        </span>
      ))}
    </div>
  )
}

export default function Legend({ mode, colorBy }) {
  // 手机上默认折叠,桌面默认展开
  const [open, setOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth > 860))

  // 标题只渲染一次(唯一 h2,landmark 由它命名);各模式只负责条目与说明
  let title = '台风等级'
  let body = (
    <>
      <div className="legend-items">
        {Object.values(TY_CATS).map((c) => (
          <span key={c.label} className="legend-item">
            <i style={{ background: `rgb(${c.color.join(',')})` }} />{c.label}
          </span>
        ))}
      </div>
      <div className="legend-items" style={{ marginTop: 6 }}>
        {Object.entries(AGENCY_COLORS).map(([a, c]) => (
          <span key={a} className="legend-item">
            <i className="dash" style={{ background: `rgb(${c.join(',')})` }} />{AGENCY_NAMES[a] || a}
          </span>
        ))}
      </div>
      <div className="legend-note">实线 = 已观测路径 · 虚线 = 预报 · 黄/橙/红圈 = 7/10/12 级风圈</div>
    </>
  )

  if (mode === 'quake') {
    title = colorBy === 'depth' ? '震源深度' : '震级'
    body = (
      <>
        <LegendItems items={colorBy === 'depth' ? DEPTH_ITEMS : MAG_ITEMS} />
        <div className="legend-note">圆圈大小 = 震级 · 扩散圈 = 24h 内 M4.5+</div>
      </>
    )
  } else if (mode === 'flight') {
    title = '飞行高度'
    body = (
      <>
        <LegendItems items={ALT_ITEMS} />
        <div className="legend-note">机头朝向 = 航向 · 虚线圈 = 数据覆盖范围(463km)· 点击飞机显示航路</div>
      </>
    )
  } else if (mode === 'satellite') {
    title = '卫星类型'
    body = (
      <>
        <LegendItems items={SAT_ITEMS} />
        <div className="legend-note">3D 地球可拖拽/缩放/旋转 · 点大小~轨道高度</div>
      </>
    )
  } else if (mode === 'ship') {
    title = '船型'
    body = (
      <>
        <LegendItems items={Object.entries(SHIP_TYPE_LABELS).map(([k, l]) => [l, SHIP_TYPE_COLORS[k]])} />
        <div className="legend-note">船头朝向 = 航向 · ⚓ 黄色圆点 = 港口 · 点击船查看档案</div>
      </>
    )
  }

  return (
    <section className="legend" aria-labelledby="legend-title" data-collapsed={open ? undefined : 'true'}>
      {/* 显式开关:原来手机端点任意位置都能收起,键盘与读屏无法操作 */}
      <button
        type="button"
        className="gp-legend-toggle gp-btn-reset gp-focusable"
        aria-expanded={open}
        aria-controls={LEGEND_BODY_ID}
        aria-label={open ? '收起图例' : '展开图例'}
        onClick={() => setOpen((v) => !v)}
      >{open ? '收起图例' : 'ℹ️ 图例'}</button>
      <div id={LEGEND_BODY_ID} hidden={!open}>
        <h2 id="legend-title" className="legend-title">{title}</h2>
        {body}
      </div>
    </section>
  )
}
