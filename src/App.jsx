import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
// MapLibre 6 通过 new URL(..., import.meta.url) 动态加载 worker,Vite 无法在打包时解析;
// 用 ?url 让 Vite 把 worker 作为静态资源输出,再显式指定地址
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
maplibregl.setWorkerUrl(maplibreWorkerUrl)
import { MapboxOverlay } from '@deck.gl/mapbox'
import { useEarthquakes } from './hooks/useEarthquakes.js'
import { useTyphoons } from './hooks/useTyphoons.js'
import { useFlights } from './hooks/useFlights.js'
import { useSatellites } from './hooks/useSatellites.js'
import { useShips } from './hooks/useShips.js'
import { buildQuakeLayers, quakePulseLayers } from './layers/quakeLayers.js'
import { buildTyphoonLayers, typhoonPulseLayers } from './layers/typhoonLayers.js'
import { buildFlightLayers, flightPulseLayers } from './layers/flightLayers.js'
import { buildShipLayers } from './layers/shipLayers.js'
import QuakePanel from './components/QuakePanel.jsx'
import TyphoonPanel from './components/TyphoonPanel.jsx'
import FlightPanel from './components/FlightPanel.jsx'
import ShipPanel from './components/ShipPanel.jsx'
// 懒加载包装:deck.gl GlobeView + @deck.gl/geo-layers 只有卫星模式用得到,
// 放进独立 chunk 后首屏不再为它付解析/执行成本(props 原样透传)。
import SatelliteGlobe from './components/SatelliteGlobeLazy.jsx'
import SatellitePanel from './components/SatellitePanel.jsx'
import Legend from './components/Legend.jsx'
import LiveRegion from './components/ui/LiveRegion.jsx'
import MapControls from './components/ui/MapControls.jsx'
import { usePrefersReducedMotion } from './components/ui/hooks.js'
// 使用指南面板与它依赖的指南正文 / 数据源登记表只在点「数据来源 / 使用指南」后才需要,
// 懒加载成独立 chunk:首屏不为它们付解析与执行成本(首屏体积门禁会拦静态引入)。
const HelpPanel = lazy(() => import('./content/HelpPanel.jsx'))
import { SITE } from './content/site.js'
import { MODULES } from './content/modules.js'
import { guideHref, guideIdForModule, moduleHref, parseHash } from './content/routes.js'
import { COPY, errorReason } from './copy.js'
import { fmtTime } from './utils/geo.js'
import { TY_CATS } from './utils/scales.js'
import { BASEMAPS, getBasemap, loadBasemapPref, saveBasemapPref, pickFastestBasemap } from './utils/basemaps.js'
import {
  modeIndex, STALE_MS, resolveDataStatus, statusCopy, shouldAnnounce,
  describeSelection, rovingIndex, flyDuration, shouldAnimatePulse,
  tleStatusCopy, computeViewportInsets, applyControlOffset,
  announceFor, reconcileSelection,
} from './utils/interaction.js'

// deck.gl tooltip 支持 html 字符串,第三方字段必须先转义,防注入
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

// 模式 id 既是导航锚点(#typhoon …),也是对应面板 section 的 id
const MODES = [
  { id: 'typhoon', label: '台风', icon: '🌀' },
  { id: 'quake', label: '地震', icon: '🌍' },
  { id: 'flight', label: '航班', icon: '✈️' },
  { id: 'satellite', label: '卫星', icon: '🛰' },
  { id: 'ship', label: '船舶', icon: '🚢' },
]

function modeFromHash() {
  if (typeof window === 'undefined') return null
  const id = window.location.hash.slice(1)
  return MODES.some((m) => m.id === id) ? id : null
}

// 地图视野 → AIS 视野 bbox [w,s,e,n];全球视野返回 null(不过滤)
function shipViewport(map) {
  const b = map.getBounds()
  const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth()
  if (!Number.isFinite(w) || !Number.isFinite(e) || e - w >= 350) return null
  const fix = (l) => ((l + 180) % 360 + 360) % 360 - 180 // 跨 180° 经线时自然形成 w > e
  return [fix(w), Math.max(-90, s), fix(e), Math.min(90, n)]
}

function getTooltip({ object }) {
  if (!object) return null
  const style = {
    background: 'rgba(12,16,30,0.92)', color: '#e8ecf6', fontSize: '12px',
    padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)',
    maxWidth: '260px',
  }
  if (object.place != null) {
    return {
      html: `<b>M${object.mag.toFixed(1)}</b> ${esc(object.place)}<br/>
        ${fmtTime(object.time)} · 深度 ${object.depth.toFixed(0)} km${object.tsunami ? '<br/>⚠️ 位于海啸预警区' : ''}`,
      style,
    }
  }
  if (object.cat != null) {
    const cat = TY_CATS[object.cat]?.label || object.cat
    const head = object.agency ? `【${esc(object.agency)} 预报】` : ''
    return {
      html: `${head}<b>${esc(cat)}</b><br/>${fmtTime(object.time)}<br/>
        风速 ${object.wind} m/s${object.pressure ? ` · 气压 ${object.pressure} hPa` : ''}`,
      style,
    }
  }
  if (object.hex != null && object.callsign != null) {
    return {
      html: `<b>${esc(object.callsign)}</b>${object.type ? ` · ${esc(object.type)}` : ''}<br/>
        ${object.onGround ? '地面' : object.altM != null ? `高度 ${object.altM} m` : ''}${object.speedKmh != null ? ` · ${object.speedKmh} km/h` : ''}<br/>
        <span style="opacity:0.7">点击追踪航路</span>`,
      style,
    }
  }
  return null
}

export default function App() {
  const appRef = useRef(null)
  const mapEl = useRef(null)
  const mapRef = useRef(null)
  const overlayRef = useRef(null)
  const tabRefs = useRef([])

  const [mode, setMode] = useState(() => modeFromHash() || 'typhoon')
  const [now, setNow] = useState(Date.now())
  const isSatellite = mode === 'satellite'
  const modeLabel = MODES[modeIndex(mode)]?.label || '数据'

  // ── 减少动态效果：镜头动画与脉冲循环都要尊重 ──
  const reduceMotion = usePrefersReducedMotion()
  const reduceMotionRef = useRef(reduceMotion)
  reduceMotionRef.current = reduceMotion

  // ── 面板开合（五个模块互斥显示，面板与图例并存） ──
  const [panelOpen, setPanelOpen] = useState(true)
  const panelOpenRef = useRef(panelOpen)
  panelOpenRef.current = panelOpen
  const togglePanel = useCallback(() => setPanelOpen((v) => !v), [])
  const ensurePanelOpen = useCallback(() => {
    if (!panelOpenRef.current) setPanelOpen(true)
  }, [])

  // ── 唯一播报通道：状态跃迁 + 选中变化 ──
  const [announce, setAnnounce] = useState('')

  // ── 内容路由:URL hash 驱动模块与使用指南(#/module/<id>、#/guide/<id>) ──
  // 刷新、分享、浏览器前进后退都能回到同一处;非法 hash 一律忽略(parseHash 返回 null)
  const [helpGuide, setHelpGuide] = useState(null)

  useEffect(() => {
    const applyHash = () => {
      const route = parseHash(window.location.hash)
      if (route?.kind === 'module') {
        setMode(route.to)
        setHelpGuide(null)
      } else {
        setHelpGuide(route ? route.to : null)
      }
    }
    applyHash()
    window.addEventListener('hashchange', applyHash)
    return () => window.removeEventListener('hashchange', applyHash)
  }, [])

  const selectModule = (id) => {
    setMode(id)
    const href = moduleHref(id)
    if (window.location.hash !== href) window.location.hash = href
  }

  const openGuide = (id) => {
    setHelpGuide(id)
    const href = guideHref(id)
    if (window.location.hash !== href) window.location.hash = href
  }

  const closeGuide = () => {
    setHelpGuide(null)
    // 清掉 hash,避免刷新后指南再次弹出;replaceState 不会触发 hashchange
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
  }

  // ── 底图：本地偏好 → 默认腾讯（国内快），无偏好时后台测速自动切换 ──
  const [basemapId, setBasemapId] = useState(() => loadBasemapPref() || 'tencent-dark')
  const [mapReady, setMapReady] = useState(false)
  const appliedBasemapRef = useRef(basemapId)

  // ── 地震状态 ──
  const [quakeParams, setQuakeParams] = useState({ range: 'day', minMag: 0, colorBy: 'mag', heatmap: false })
  const eq = useEarthquakes(quakeParams.range)
  const [selectedQuake, setSelectedQuake] = useState(null)
  const quakes = useMemo(
    () => eq.quakes.filter((q) => q.mag >= quakeParams.minMag),
    [eq.quakes, quakeParams.minMag]
  )

  // ── 台风状态 ──
  const ty = useTyphoons()
  const [activeId, setActiveId] = useState(null)
  const typhoon = useMemo(
    () => ty.typhoons.find((t) => t.id === activeId) || ty.typhoons[0] || null,
    [ty.typhoons, activeId]
  )
  const [timeIdx, setTimeIdx] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(2)
  const [agencies, setAgencies] = useState({})

  // 数据刷新把时间轴推到末尾时可能短暂越界(渲染先于 effect),统一用安全下标
  const trackLen = typhoon?.track?.length || 0
  const safeIdx = trackLen ? Math.min(Math.max(timeIdx, 0), trackLen - 1) : 0

  // ── 航班状态 ──
  const BEIJING = [116.4, 39.9]
  const [flightCenter, setFlightCenter] = useState(BEIJING)
  const firstFlightVisitRef = useRef(true)
  const fl = useFlights(flightCenter, mode === 'flight')
  const [selectedFlight, setSelectedFlight] = useState(null)
  const [flightInfo, setFlightInfo] = useState(null) // { route, photo }
  const [flightInfoLoading, setFlightInfoLoading] = useState(false)

  // ── 卫星状态 ──
  const sat = useSatellites(mode === 'satellite')
  const [selectedSat, setSelectedSat] = useState(null)
  const [orbitPath, setOrbitPath] = useState([])
  const [showFootprint, setShowFootprint] = useState(true)
  const visibleGroupsRef = useRef(sat.visibleGroups)
  visibleGroupsRef.current = sat.visibleGroups

  // ── 船舶状态 ──
  const [shipBbox, setShipBbox] = useState(null) // 地图视野,用于 AIS 下行过滤
  const ship = useShips(mode === 'ship', shipBbox)
  const [selectedShip, setSelectedShip] = useState(null)
  const [shipColorBy, setShipColorBy] = useState('type')
  const [visibleTypes, setVisibleTypes] = useState({})
  const [visibleCountries, setVisibleCountries] = useState(new Set())
  const [shipSimSpeed, setShipSimSpeed] = useState(60)

  // 镜头/选中相关的新鲜值走 ref，避免把回调身份带进图层依赖
  const typhoonRef = useRef(typhoon)
  typhoonRef.current = typhoon
  const flightCenterRef = useRef(flightCenter)
  flightCenterRef.current = flightCenter

  // ── 模块状态（单一事实来源：顶栏、面板徽标、状态块、播报都用它） ──
  // 卫星单独走 TLE 契约：原因码 / 来源 / stale 副本都要落到中文说明上，绝不把旧副本说成实时
  const satStatus = useMemo(() => tleStatusCopy({
    count: sat.satellites.length,
    now,
    updatedAt: sat.updatedAt,
    tleAge: sat.tleAge,
    loading: sat.loading,
    refreshing: sat.refreshing,
    error: sat.error ? errorReason(sat.error) : null,
    tleStatus: sat.tleStatus,
    tleSource: sat.tleSource,
    stale: sat.stale,
    degraded: sat.degraded,
    tleWarn: sat.tleWarn,
    tleExpired: sat.tleExpired,
    clockSkewMs: sat.clockSkewMs,
    degradedReasons: sat.tleDegradedReasons,
    sourceNotes: sat.tleSourceNotes,
    meta: sat.tleMeta,
    dropped: sat.tleDropped,
    refreshError: sat.tleRefreshError,
  }), [
    now, sat.satellites.length, sat.updatedAt, sat.tleAge, sat.loading, sat.refreshing, sat.error,
    sat.tleStatus, sat.tleSource, sat.stale, sat.degraded, sat.tleWarn, sat.tleExpired,
    sat.clockSkewMs, sat.tleDegradedReasons, sat.tleSourceNotes, sat.tleMeta, sat.tleDropped,
    sat.tleRefreshError,
  ])

  const statuses = useMemo(() => ({
    typhoon: statusCopy(resolveDataStatus({
      loading: ty.source === 'loading', refreshing: ty.refreshing, error: ty.error,
      count: ty.typhoons.length, updatedAt: ty.updatedAt, now, staleMs: STALE_MS.typhoon,
      stale: ty.stale, degraded: ty.degraded, demo: ty.source === 'sample', snapshot: ty.source === 'history',
    }), { module: 'typhoon', error: ty.error, updatedAt: ty.updatedAt, now }),
    quake: statusCopy(resolveDataStatus({
      loading: eq.loading, refreshing: eq.refreshing, error: eq.error,
      count: quakes.length, updatedAt: eq.updatedAt, now, staleMs: STALE_MS.quake,
      stale: eq.stale, degraded: eq.degraded,
    }), { module: 'quake', error: eq.error, updatedAt: eq.updatedAt, now }),
    flight: statusCopy(resolveDataStatus({
      loading: fl.loading, refreshing: fl.refreshing, error: fl.error,
      count: fl.flights.length, updatedAt: fl.updatedAt, now, staleMs: STALE_MS.flight,
      stale: fl.stale, degraded: fl.degraded,
    }), { module: 'flight', error: fl.error, updatedAt: fl.updatedAt, now }),
    satellite: satStatus,
    ship: statusCopy(resolveDataStatus({
      connecting: ship.mode === 'connecting', refreshing: ship.refreshing, error: ship.error,
      count: ship.ships.length, updatedAt: ship.updatedAt, now, staleMs: STALE_MS.ship,
      stale: ship.stale, degraded: ship.degraded, demo: ship.mode === 'demo',
    }), { module: 'ship', error: ship.error, updatedAt: ship.updatedAt, now }),
  }), [
    now,
    ty.source, ty.error, ty.typhoons.length, ty.updatedAt, ty.refreshing, ty.stale, ty.degraded,
    eq.loading, eq.error, eq.updatedAt, eq.refreshing, eq.stale, eq.degraded, quakes.length,
    fl.loading, fl.error, fl.updatedAt, fl.refreshing, fl.stale, fl.degraded, fl.flights.length,
    satStatus,
    ship.mode, ship.error, ship.updatedAt, ship.refreshing, ship.stale, ship.degraded, ship.ships.length,
  ])

  const status = statuses[mode]

  // 状态跃迁播报（同一模块内比较，切换模块不误报）
  const lastCodeRef = useRef({})
  useEffect(() => {
    const code = status.code
    const prev = lastCodeRef.current[mode]
    lastCodeRef.current[mode] = code
    if (!shouldAnnounce(prev, code)) return
    // 面板展开时状态块自带 role="alert"，这里不再重复播报同一句
    const msg = announceFor(status, { modeLabel, panelOpen })
    if (msg) setAnnounce(msg)
  }, [mode, modeLabel, status, panelOpen])

  // 初始化地图
  useEffect(() => {
    const map = new maplibregl.Map({
      container: mapEl.current,
      style: getBasemap(appliedBasemapRef.current).style,
      center: [128, 22],
      zoom: 3.6,
      minZoom: 1,
    })
    map.on('load', () => {
      setMapReady(true)
      setShipBbox(shipViewport(map))
      // MapLibre 自带英文 aria-label / title，改成中文并说明键盘用法
      const canvas = map.getCanvas?.()
      canvas?.setAttribute('aria-label', '交互式地图：方向键平移，加号与减号缩放；地图上的目标也可在左侧列表中选择')
      const container = map.getContainer?.()
      const zoomIn = container?.querySelector('.maplibregl-ctrl-zoom-in')
      const zoomOut = container?.querySelector('.maplibregl-ctrl-zoom-out')
      zoomIn?.setAttribute('aria-label', '放大地图')
      zoomIn?.setAttribute('title', '放大地图')
      zoomOut?.setAttribute('aria-label', '缩小地图')
      zoomOut?.setAttribute('title', '缩小地图')
    })
    // 地图移动后更新航班查询中心(防抖)
    let moveTimer
    map.on('moveend', () => {
      clearTimeout(moveTimer)
      moveTimer = setTimeout(() => {
        const c = map.getCenter()
        setFlightCenter([c.lng, c.lat])
        setShipBbox(shipViewport(map))
      }, 700)
    })
    const overlay = new MapboxOverlay({ interleaved: false, layers: [], getTooltip })
    map.addControl(overlay)
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right')
    mapRef.current = map
    overlayRef.current = overlay
    window.__map = map // 调试用
    window.__overlay = overlay
    // 无手动偏好时测速选最快底图
    if (!loadBasemapPref()) pickFastestBasemap().then((id) => setBasemapId(id))
    return () => {
      clearTimeout(moveTimer)
      map.remove()
    }
  }, [])

  // 底图切换
  useEffect(() => {
    const map = mapRef.current
    if (!map || appliedBasemapRef.current === basemapId) return
    appliedBasemapRef.current = basemapId
    map.setStyle(getBasemap(basemapId).style)
  }, [basemapId])

  // 导航是锚点链接,模式跟随地址栏片段:可直达、刷新保留、支持浏览器前进/后退
  useEffect(() => {
    const onHashChange = () => {
      const id = modeFromHash()
      if (id) setMode(id) // 未知片段(其他页内锚点)不打断当前模式
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // 倒计时/相对时间时钟
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10000)
    return () => clearInterval(t)
  }, [])

  // 台风数据到达 → 跳到最新位置
  useEffect(() => {
    if (typhoon) setTimeIdx(typhoon.track.length - 1)
  }, [typhoon?.id, typhoon?.track.length])

  // 回放推进
  useEffect(() => {
    if (!playing || !typhoon) return
    const iv = setInterval(() => {
      setTimeIdx((i) => {
        if (i >= typhoon.track.length - 1) { setPlaying(false); return i }
        return i + 1
      })
    }, 800 / speed)
    return () => clearInterval(iv)
  }, [playing, speed, typhoon])

  // ── 视口内边距：实测顶栏与面板，避免目标被遮住 ──
  // 面板收起/展开、顶栏变两行、窗口缩放都会改变可用区域，必须重新测量并同步给地图。
  const insetsRef = useRef(null)
  const measureInsets = useCallback(() => {
    const root = appRef.current
    if (!root || typeof window === 'undefined') return null
    const headerEl = root.querySelector('.header')
    const panelEl = root.querySelector('.panel')
    const next = computeViewportInsets({
      panelRect: panelEl?.getBoundingClientRect?.() || null,
      headerHeight: headerEl?.getBoundingClientRect?.().height ?? null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    insetsRef.current = next
    return next
  }, [])

  // 面板开合后：重新测量 → 抬升右下控件（内联样式，不依赖样式表的 --sheet-h）→ resize 地图
  const syncMapViewport = useCallback(() => {
    const map = mapRef.current
    const next = measureInsets()
    const ctrl = map?.getContainer?.()?.querySelector?.('.maplibregl-ctrl-bottom-right')
    applyControlOffset(ctrl, next)
    map?.resize?.()
    return next
  }, [measureInsets])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const raf = requestAnimationFrame(() => { syncMapViewport() })
    return () => cancelAnimationFrame(raf)
  }, [panelOpen, mode, mapReady, syncMapViewport])

  useEffect(() => {
    const root = appRef.current
    if (!root || typeof window === 'undefined') return
    const onResize = () => { syncMapViewport() }
    window.addEventListener('resize', onResize)
    let ro = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { syncMapViewport() })
      const headerEl = root.querySelector('.header')
      const panelEl = root.querySelector('.panel')
      if (headerEl) ro.observe(headerEl)
      if (panelEl) ro.observe(panelEl)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      ro?.disconnect()
    }
  }, [mode, panelOpen, mapReady, syncMapViewport])

  // 模块默认镜头（模式切换与"复位视野"共用；force=true 时强制回到默认视角）
  const flyToMode = useCallback((targetMode, { force = false } = {}) => {
    const map = mapRef.current
    if (!map) return
    if (targetMode === 'satellite') {
      // 卫星模式用独立 3D 地球,MapLibre 常驻后台(不卸载,避免白屏)
      overlayRef.current?.setProps({ layers: [] })
      return
    }
    // 从卫星模式返回时容器尺寸可能变化,恢复渲染
    requestAnimationFrame(() => map.resize())
    const dur = (ms) => flyDuration(ms, reduceMotionRef.current)
    if (targetMode === 'quake') {
      map.flyTo({ center: [150, 8], zoom: 1.6, duration: dur(1200) })
    } else if (targetMode === 'ship') {
      // 马六甲海峡视角
      map.flyTo({ center: [101.0, 2.0], zoom: 6, duration: dur(1200) })
    } else if (targetMode === 'flight') {
      if (force || firstFlightVisitRef.current) {
        // 首次进入/手动复位:无论此前地图在哪,都以北京为起始视角
        firstFlightVisitRef.current = false
        setFlightCenter(BEIJING)
        map.flyTo({ center: BEIJING, zoom: 5.5, duration: dur(1200) })
      } else if (map.getZoom() < 4) {
        map.flyTo({ center: flightCenterRef.current, zoom: 5, duration: dur(1000) })
      }
    } else {
      const t = typhoonRef.current
      if (!t) return
      const pts = [...t.track.map((p) => p.coord), ...Object.values(t.forecasts).flat().map((p) => p.coord)]
      if (!pts.length) return
      const lons = pts.map((p) => p[0]), lats = pts.map((p) => p[1])
      // padding 一律来自实测（顶栏真实高度 + 面板真实占位），不再写死 70 / 50% 视口
      const insets = insetsRef.current || measureInsets() || computeViewportInsets({})
      map.fitBounds(
        [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        {
          padding: { top: insets.top, bottom: insets.bottom, left: insets.left, right: insets.right },
          duration: dur(1200),
          maxZoom: 6,
        }
      )
    }
  }, [measureInsets])

  // 模式切换 → 镜头
  useEffect(() => {
    flyToMode(mode)
  }, [mode, typhoon?.id, flyToMode])

  const onResetView = useCallback(() => { flyToMode(mode, { force: true }) }, [mode, flyToMode])

  // ── 选中：统一走"展开面板 + 播报" ──
  const onSelectQuake = useCallback((q) => {
    setSelectedQuake(q)
    ensurePanelOpen()
    setAnnounce(describeSelection('quake', q))
    mapRef.current?.flyTo({ center: q.coord, zoom: 5.5, duration: flyDuration(900, reduceMotionRef.current) })
  }, [ensurePanelOpen])

  const onClearQuake = useCallback(() => {
    setSelectedQuake(null)
    setAnnounce('已取消选中地震')
  }, [])

  const onClickTrackPoint = useCallback((info) => {
    if (info?.index != null) { setPlaying(false); setTimeIdx(info.index) }
  }, [])

  const onSelectFlight = useCallback((f) => {
    setSelectedFlight(f.hex)
    setFlightInfo(null)
    setFlightInfoLoading(true)
    ensurePanelOpen()
    setAnnounce(describeSelection('flight', f))
    fl.loadServerTrail(f.hex)
    fl.loadFlightInfo(f.hex, f.callsign)
      .then((info) => { if (info) setFlightInfo(info) })
      .finally(() => setFlightInfoLoading(false))
    const map = mapRef.current
    if (map && map.getZoom() < 6) {
      map.flyTo({ center: f.coord, zoom: 6.5, duration: flyDuration(800, reduceMotionRef.current) })
    }
  }, [fl.loadServerTrail, fl.loadFlightInfo, ensurePanelOpen])

  const onClearFlight = useCallback(() => {
    setSelectedFlight(null)
    setFlightInfo(null)
    setFlightInfoLoading(false)
    setAnnounce('已取消选中航班')
  }, [])

  const onSelectSat = useCallback((s) => {
    setSelectedSat(s)
    ensurePanelOpen()
    setAnnounce(describeSelection('satellite', s))
  }, [ensurePanelOpen])

  const onClearSat = useCallback(() => {
    setSelectedSat(null)
    setAnnounce('已取消选中卫星')
  }, [])

  // 轨道随选中对象重算：数据从旧快照升级为新一份时，轨道也必须跟着换
  useEffect(() => {
    setOrbitPath(selectedSat ? sat.getOrbitPath(selectedSat) : [])
  }, [selectedSat, sat.getOrbitPath])

  // 数据换新（本地旧快照 → Worker 更新一份）后的选中项对账：
  // 仍存在 → 指向新对象，保持选中；确实消失 → 明确取消并播报，绝不静默丢失。
  // 只做状态对账，不触发任何镜头动画或滚动。
  useEffect(() => {
    if (!selectedSat) return
    const inList = sat.satellites.some((s) => s.norad === selectedSat.norad)
    // 列表只含地平线以上的目标：以完整星历为准判断是否真的消失
    const exists = inList || sat.getOrbitPath(selectedSat, 24).length > 0
    const r = reconcileSelection(selectedSat, sat.satellites, { exists })
    if (!r.changed) return
    setSelectedSat(r.next)
    if (r.cleared) setAnnounce('已取消选中卫星：更新后的星历数据中不再包含该目标')
  }, [sat.satellites, sat.getOrbitPath, selectedSat])

  const onSelectShip = useCallback((s) => {
    setSelectedShip(s)
    ensurePanelOpen()
    setAnnounce(describeSelection('ship', s))
    const map = mapRef.current
    if (map && map.getZoom() < 7) {
      map.flyTo({ center: s.coord, zoom: 8, duration: flyDuration(800, reduceMotionRef.current) })
    }
  }, [ensurePanelOpen])

  const onClearShip = useCallback(() => {
    setSelectedShip(null)
    setAnnounce('已取消选中船舶')
  }, [])

  // "定位选中"目标
  const locateTarget = useMemo(() => {
    if (mode === 'quake') return selectedQuake
    if (mode === 'flight') return fl.flights.find((f) => f.hex === selectedFlight) || null
    if (mode === 'ship') return selectedShip
    if (mode === 'typhoon') return typhoon?.track?.[safeIdx] || null
    return null
  }, [mode, selectedQuake, fl.flights, selectedFlight, selectedShip, typhoon, safeIdx])

  const onLocateSelected = useCallback(() => {
    const map = mapRef.current
    const t = locateTarget
    if (!map || !t?.coord) return
    map.flyTo({
      center: t.coord,
      zoom: Math.max(map.getZoom(), 6),
      duration: flyDuration(800, reduceMotionRef.current),
    })
  }, [locateTarget])

  // 模拟速度同步
  useEffect(() => {
    ship.setSimSpeed(shipSimSpeed)
  }, [shipSimSpeed, ship])

  // 构建静态图层（不含动画帧）
  const layers = useMemo(() => {
    if (mode === 'satellite') return [] // 卫星页用 deck.gl Globe,隐藏模板不重建图层
    if (mode === 'quake') {
      return buildQuakeLayers({
        quakes, colorBy: quakeParams.colorBy, heatmap: quakeParams.heatmap,
        onClick: (info) => info.object && onSelectQuake(info.object),
      })
    }
    if (mode === 'flight') {
      return buildFlightLayers({
        flights: fl.flights, trails: fl.trails, selectedHex: selectedFlight,
        selectedRoute: flightInfo?.route || null, center: flightCenter,
        onClick: (info) => info.object && onSelectFlight(info.object),
      })
    }
    if (mode === 'ship') {
      return buildShipLayers({
        ships: ship.ships, selected: selectedShip, colorBy: shipColorBy,
        visibleTypes, visibleCountries,
        onClick: (info) => info.object && onSelectShip(info.object),
      })
    }
    return buildTyphoonLayers({ typhoon, timeIdx: safeIdx, agencies, onClickPoint: onClickTrackPoint })
  }, [mode, quakes, quakeParams.colorBy, quakeParams.heatmap, typhoon, safeIdx, agencies, onSelectQuake, onClickTrackPoint, fl.flights, fl.trails, fl.trailsVersion, selectedFlight, flightInfo, flightCenter, onSelectFlight, ship.ships, selectedShip, shipColorBy, visibleTypes, visibleCountries, onSelectShip])

  // 脉冲动画源
  const pulseSource = useMemo(() => {
    if (mode === 'satellite') return null
    if (mode === 'quake') {
      if (quakeParams.heatmap) return null
      const recent = quakes.filter((q) => now - q.time < 24 * 3.6e6 && q.mag >= 4.5)
      return recent.length ? { type: 'quake', data: recent } : null
    }
    if (mode === 'flight') {
      const sel = fl.flights.find((f) => f.hex === selectedFlight)
      return sel ? { type: 'flight', data: sel } : null
    }
    if (mode === 'ship') {
      return selectedShip ? { type: 'ship', data: selectedShip } : null
    }
    const current = typhoon?.track[safeIdx]
    return current ? { type: 'typhoon', data: current } : null
  }, [mode, quakes, quakeParams.heatmap, typhoon, safeIdx, now, fl.flights, selectedFlight, selectedShip])

  // rAF 动画循环：直接更新 overlay，不触发 React 渲染
  useEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    // 静态图层立即应用（rAF 在后台标签页会被节流，不能依赖它做首次渲染）
    overlay.setProps({ layers })
    // 无脉冲动画的模式(如船舶)只需静态图层,不需要动画循环；减少动态效果时同样跳过
    if (!pulseSource || pulseSource.type === 'ship' || !shouldAnimatePulse(reduceMotion, false)) return
    let raf, last = 0
    const loop = (t) => {
      // window.__animPaused: 测试/截图时暂停动画,让渲染管线进入空闲
      if (!window.__animPaused && t - last > 66) {
        last = t
        const pulse = pulseSource.type === 'quake'
          ? quakePulseLayers(pulseSource.data, t)
          : pulseSource.type === 'flight'
            ? flightPulseLayers(pulseSource.data, t)
            : typhoonPulseLayers(pulseSource.data, t)
        overlay.setProps({ layers: [...layers, ...pulse] })
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [layers, pulseSource, reduceMotion])

  const refresh = mode === 'quake' ? eq.refresh : mode === 'flight' ? fl.refresh : mode === 'satellite' ? sat.refresh : mode === 'ship' ? ship.refresh : ty.refresh

  // 刷新按钮：busy 时用 aria-disabled（不丢焦点），避免连点
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const onRefresh = useCallback(() => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    Promise.resolve()
      .then(() => refresh?.())
      .catch(() => { /* 失败由各模块状态块呈现 */ })
      .finally(() => { busyRef.current = false; setBusy(false) })
  }, [refresh])

  // 切换模块时不要让上一个模块的 busy 状态卡住新模块
  useEffect(() => {
    busyRef.current = false
    setBusy(false)
  }, [mode])

  // tablist 方向键：只移动焦点（手动激活），Enter/Space 由 button 原生行为切换模块
  const onTabKeyDown = (e, i) => {
    const next = rovingIndex(i, e.key, MODULES.length)
    if (next < 0) return
    e.preventDefault()
    tabRefs.current[next]?.focus()
  }

  const isShip = mode === 'ship'
  const staleish = status.tone === 'warn' || status.tone === 'error'

  const panel = isSatellite ? (
    <SatellitePanel
      satellites={sat.satellites}
      satinfo={sat.satinfo}
      selected={selectedSat}
      onSelect={onSelectSat}
      onClear={onClearSat}
      visibleGroups={sat.visibleGroups}
      setVisibleGroups={sat.setVisibleGroups}
      speed={sat.speed}
      setTimeSpeed={sat.setTimeSpeed}
      resetTime={sat.resetTime}
      simTimeRef={sat.simTimeRef}
      showFootprint={showFootprint}
      setShowFootprint={setShowFootprint}
      loading={sat.loading}
      progress={sat.progress}
      error={sat.error}
      updatedAt={sat.updatedAt}
      tleAge={sat.tleAge}
      tleWarn={sat.tleWarn}
      tleExpired={sat.tleExpired}
      status={statuses.satellite}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
    />
  ) : mode === 'quake' ? (
    <QuakePanel
      quakes={quakes} params={quakeParams} setParams={setQuakeParams}
      selected={selectedQuake} onSelect={onSelectQuake} onClear={onClearQuake}
      loading={eq.loading} error={eq.error} now={now} updatedAt={eq.updatedAt}
      status={statuses.quake}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
    />
  ) : mode === 'flight' ? (
    <FlightPanel
      flights={fl.flights} selected={selectedFlight} onSelect={onSelectFlight} onClear={onClearFlight}
      flightInfo={flightInfo} infoLoading={flightInfoLoading}
      loading={fl.loading} error={fl.error} updatedAt={fl.updatedAt} source={fl.source} now={now}
      status={statuses.flight}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
    />
  ) : isShip ? (
    <ShipPanel
      ships={ship.ships} selected={selectedShip} onSelect={onSelectShip} onClear={onClearShip}
      mode={ship.mode} error={ship.error} source={ship.source} updatedAt={ship.updatedAt}
      colorBy={shipColorBy} setColorBy={setShipColorBy}
      visibleTypes={visibleTypes} setVisibleTypes={setVisibleTypes}
      visibleCountries={visibleCountries} setVisibleCountries={setVisibleCountries}
      simSpeed={shipSimSpeed} setSimSpeed={setShipSimSpeed}
      resetSim={ship.resetSim} simTimeRef={ship.simRef}
      status={statuses.ship}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
    />
  ) : (
    <TyphoonPanel
      typhoons={ty.typhoons} activeId={typhoon?.id} setActiveId={setActiveId} typhoon={typhoon}
      timeIdx={safeIdx} setTimeIdx={setTimeIdx}
      playing={playing} setPlaying={setPlaying} speed={speed} setSpeed={setSpeed}
      agencies={agencies} setAgencies={setAgencies}
      source={ty.source} error={ty.error} now={now} updatedAt={ty.updatedAt}
      status={statuses.typhoon}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
    />
  )

  return (
    <div ref={appRef} className="app" data-mode={mode} data-panel-open={panelOpen ? 'true' : 'false'}>
      <a className="gp-skip-link" href="#gp-main">跳到主内容</a>

      <header className="header">
        <h1 className="brand">
          <span className="brand-logo" aria-hidden="true">{SITE.logo}</span>
          <span className="brand-name">{SITE.name}</span>
          <span className="brand-sub">{SITE.tagline}</span>
        </h1>
        <nav className="tabs" role="tablist" aria-label="数据模块" aria-orientation="horizontal">
          {MODULES.map((m, i) => (
            <button
              key={m.id}
              ref={(el) => { tabRefs.current[i] = el }}
              type="button"
              role="tab"
              id={`gp-tab-${m.id}`}
              aria-selected={mode === m.id}
              aria-controls="gp-tabpanel"
              tabIndex={mode === m.id ? 0 : -1}
              className={mode === m.id ? 'tab active gp-focusable' : 'tab gp-focusable'}
              onClick={() => selectModule(m.id)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
            >{m.icon} {m.label}</button>
          ))}
        </nav>
        <div className="header-right">
          {!isSatellite && (
            <>
              <label className="gp-sr-only" htmlFor="gp-basemap">选择底图</label>
              <select
                id="gp-basemap"
                className="basemap-select gp-focusable"
                value={basemapId}
                onChange={(e) => { setBasemapId(e.target.value); saveBasemapPref(e.target.value) }}
                title="切换底图"
              >
                {BASEMAPS.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </>
          )}
          {/* 绿色脉冲点只在"实时"时出现，避免把旧数据/演示数据暗示成实时 */}
          {status.tone === 'live' && <span className="pulse-dot" aria-hidden="true" />}
          <span className={`updated${staleish ? ' is-stale' : ''}`}>{status.headline}</span>
          <button
            type="button"
            className="refresh-btn gp-focusable"
            aria-label={`立即刷新${modeLabel}数据`}
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            onClick={onRefresh}
          >⟳</button>
        </div>
      </header>

      <main className="map-wrap" id="gp-main" tabIndex={-1} aria-label="地图与数据面板">
        {/* 地图常驻:卫星模式只隐藏,不卸载(卸载会让 MapLibre canvas 脱离 DOM,返回后白屏) */}
        <div ref={mapEl} className="map" style={{ visibility: isSatellite ? 'hidden' : 'visible' }} />
        {!mapReady && !isSatellite && (
          <div className="map-loading" role="status"><span className="spinner" aria-hidden="true" />{COPY.common.basemapLoading}</div>
        )}
        {/* 内容入口(导航信息):浮在地图右上角,不占顶栏宽度,窄屏顶栏不会溢出。
            地图控件(地图操作)另放在右边缘中部 / 移动端地图区左上角,两者分区不互相遮挡。 */}
        <div className="help-entries">
          <a className="help-entry" href={guideHref('data-sources')} aria-label="数据来源与免责声明">
            <span className="entry-icon" aria-hidden="true">📚</span>
            <span className="entry-text">数据来源</span>
          </a>
          <button
            type="button"
            className="help-entry"
            onClick={() => openGuide(guideIdForModule(mode))}
            aria-label="打开当前模块的使用指南"
            title="打开当前模块的使用指南"
          >
            <span className="entry-icon" aria-hidden="true">❓</span>
            <span className="entry-text">使用指南</span>
          </button>
        </div>
        {isSatellite && (
          <SatelliteGlobe
            positionsRef={sat.positionsRef}
            frameRef={sat.frameRef}
            visibleGroupsRef={visibleGroupsRef}
            selected={selectedSat}
            orbitPath={orbitPath}
            showFootprint={showFootprint}
            onClick={onSelectSat}
          />
        )}
        {!isSatellite && (
          <MapControls
            onReset={onResetView}
            onLocate={onLocateSelected}
            canLocate={!!locateTarget?.coord}
            locateLabel={`定位到当前选中的${modeLabel}目标`}
          />
        )}
        <div id="gp-tabpanel" role="tabpanel" aria-labelledby={`gp-tab-${mode}`} tabIndex={-1}>
          {panel}
        </div>
        <Legend mode={mode} colorBy={quakeParams.colorBy} />
        <LiveRegion text={announce} />
      </main>
      {helpGuide && (
        <Suspense fallback={<aside className="help-panel" role="status" aria-live="polite">{COPY.common.helpLoading}</aside>}>
          <HelpPanel guideId={helpGuide} onClose={closeGuide} />
        </Suspense>
      )}
    </div>
  )
}
