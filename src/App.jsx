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
import { FOCUS_FLY_MS, FOCUS_PAN_MS, planMapFocus } from './layers/selectFocus.js'
import TyphoonPanel from './components/TyphoonPanel.jsx'
// 非默认模块的面板按需加载:首屏只保留默认的台风面板,其余四个各自成 chunk,
// 既不给首屏体积门禁增加负担,也保持切换模块时的真实面板语义。
const QuakePanel = lazy(() => import('./components/QuakePanel.jsx'))
const FlightPanel = lazy(() => import('./components/FlightPanel.jsx'))
const ShipPanel = lazy(() => import('./components/ShipPanel.jsx'))
const SatellitePanel = lazy(() => import('./components/SatellitePanel.jsx'))
// 懒加载包装:deck.gl GlobeView + @deck.gl/geo-layers 只有卫星模式用得到,
// 放进独立 chunk 后首屏不再为它付解析/执行成本(props 原样透传)。
import SatelliteGlobe from './components/SatelliteGlobeLazy.jsx'
import Legend from './components/Legend.jsx'
import LiveRegion from './components/ui/LiveRegion.jsx'
import MapControls from './components/ui/MapControls.jsx'
import { usePrefersReducedMotion, useHeatmapLayerState } from './components/ui/hooks.js'
// 使用指南面板与它依赖的指南正文 / 数据源登记表只在点「数据来源 / 使用指南」后才需要,
// 懒加载成独立 chunk:首屏不为它们付解析与执行成本(首屏体积门禁会拦静态引入)。
const HelpPanel = lazy(() => import('./content/HelpPanel.jsx'))
import { SITE } from './content/site.js'
import { MODULES } from './content/modules.js'
import { guideHref, guideIdForModule, moduleHref, parseHash } from './content/routes.js'
import { COPY, errorReason } from './copy.js'
import { fmtTime, continuousLonRange } from './utils/geo.js'
import { AGENCY_NAMES, TY_CATS } from './utils/scales.js'
import { SHIP_TYPE_LABELS } from './data/shipData.js'
import { BASEMAPS, getBasemap, loadBasemapPref, saveBasemapPref, pickFastestBasemap } from './utils/basemaps.js'
import {
  modeIndex, STALE_MS, resolveDataStatus, statusCopy, shouldAnnounce,
  describeSelection, rovingIndex, flyDuration, shouldAnimatePulse,
  tleStatusCopy, computeViewportInsets, applyControlOffset,
  announceFor, reconcileSelection, compactStatusText,
  flightSourceText, typhoonOriginText,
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

// 初始/变更路由统一走 parseHash：#/module/<id> 首帧直接就是正确模块，
// 不先渲染台风再在 effect 里纠正(A-15)；legacy #typhoon 等继续兼容。
function legacyModeFromHash() {
  if (typeof window === 'undefined') return null
  const id = window.location.hash.slice(1)
  return MODES.some((m) => m.id === id) ? id : null
}

function modeFromHash() {
  if (typeof window === 'undefined') return null
  const route = parseHash(window.location.hash)
  if (route?.kind === 'module') return route.to
  return legacyModeFromHash()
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
  if (object.kind === 'port') {
    return {
      html: `<b>⚓ ${esc(object.fullName || object.name)}</b><br/><span style="opacity:0.7">港口锚点</span>`,
      style,
    }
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
  if (object.mmsi != null && object.coord) {
    const typeLabel = SHIP_TYPE_LABELS[object.type] || '未知船型'
    return {
      html: `<b>${esc(object.name)}</b> · ${esc(typeLabel)}<br/>
        ${esc(object.country || '船旗未知')}${object.speedKnots != null ? ` · ${Number(object.speedKnots).toFixed(1)} 节` : ''}<br/>
        <span style="opacity:0.7">点击查看 MMSI、目的港与档案</span>`,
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

  // ── 选中动作令牌：每次「明确的选择」自增一次 ──
  // 面板据此把详情区滚进可视区域（回放推进 / 轮询刷新不会触发）；
  // 卫星地球据此重新居中（同一颗星再点一次也要转回去）。
  const [revealToken, setRevealToken] = useState(0)
  const [satFocusNonce, setSatFocusNonce] = useState(0)
  const bumpReveal = useCallback(() => setRevealToken((n) => n + 1), [])

  // ── 用户手势状态：正在拖动 / 缩放地图时不抢镜头，选中请求排队到手势结束 ──
  const gestureRef = useRef({ active: false, at: 0 })
  const pendingFocusRef = useRef(null)
  const focusTimerRef = useRef(null)

  // ── 内容路由:URL hash 驱动模块与使用指南(#/module/<id>、#/guide/<id>) ──
  // 刷新、分享、浏览器前进后退都能回到同一处;非法 hash 一律忽略(parseHash 返回 null)
  const [helpGuide, setHelpGuide] = useState(null)

  useEffect(() => {
    const applyHash = () => {
      const route = parseHash(window.location.hash)
      if (route?.kind === 'module') {
        setMode(route.to)
        setHelpGuide(null)
        return
      }
      if (route?.kind === 'guide') {
        setHelpGuide(route.to)
        return
      }
      // legacy #typhoon 等仍可切换模块;未知片段(其他页内锚点)不打断当前模式
      const legacy = legacyModeFromHash()
      if (legacy) {
        setMode(legacy)
        setHelpGuide(null)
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
    // 关闭指南恢复当前模块的模块 hash，而不是清空 hash(A-14)：
    // 刷新/分享后仍回到同一模块，不会退回默认台风。replaceState 不触发 hashchange。
    const href = moduleHref(mode)
    if (window.location.hash !== href) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${href}`)
    }
  }

  // ── 底图：本地偏好 → 默认腾讯（国内快），无偏好时后台测速自动切换 ──
  const [basemapId, setBasemapId] = useState(() => loadBasemapPref() || 'tencent-dark')
  const [mapReady, setMapReady] = useState(false)
  const appliedBasemapRef = useRef(basemapId)
  // 当前地图视野(zoom + bbox):港口标签按视口裁剪/低缩放只留主要港口(A-24)
  const [mapView, setMapView] = useState(null)

  // ── 地震状态 ──
  const [quakeParams, setQuakeParams] = useState({ range: 'day', minMag: 0, colorBy: 'mag', heatmap: false })
  // A-36:只有地震模块激活时才轮询
  const eq = useEarthquakes(quakeParams.range, mode === 'quake')
  const heatmapState = useHeatmapLayerState()
  const [selectedQuake, setSelectedQuake] = useState(null)
  const quakes = useMemo(
    () => eq.quakes.filter((q) => q.mag >= quakeParams.minMag),
    [eq.quakes, quakeParams.minMag]
  )

  // ── 台风状态 ──
  // A-36:非活动模块不轮询;切回台风模块时按需刷新
  const ty = useTyphoons(mode === 'typhoon')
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
  // 详情异步请求令牌:选中变化/取消/目标消失后,迟到的航线照片不得回填到新详情
  const flightInfoSeqRef = useRef(0)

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
    // Worker 响应头契约(A-38):X-Cache 回源/陈旧副本、Retry-After 进入状态说明
    workerCache: sat.tleWorkerCache,
    workerStaleAgeMs: sat.tleWorkerStaleAgeMs,
    retryAfterS: sat.tleRetryAfterS,
  }), [
    now, sat.satellites.length, sat.updatedAt, sat.tleAge, sat.loading, sat.refreshing, sat.error,
    sat.tleStatus, sat.tleSource, sat.stale, sat.degraded, sat.tleWarn, sat.tleExpired,
    sat.clockSkewMs, sat.tleDegradedReasons, sat.tleSourceNotes, sat.tleMeta, sat.tleDropped,
    sat.tleRefreshError, sat.tleWorkerCache, sat.tleWorkerStaleAgeMs, sat.tleRetryAfterS,
  ])

  const statuses = useMemo(() => {
    const shipConnecting = ship.mode === 'connecting'
    const shipSt = statusCopy(resolveDataStatus({
      connecting: shipConnecting, refreshing: ship.refreshing, error: ship.error,
      count: ship.ships.length, updatedAt: ship.updatedAt, now, staleMs: STALE_MS.ship,
      stale: ship.stale, degraded: ship.degraded, demo: ship.mode === 'demo',
    }), {
      module: 'ship',
      // 船舶 error 已是完整中文句子：演示时只作为 detail，避免二次包裹
      error: ship.mode === 'demo' ? null : ship.error,
      detail: ship.mode === 'demo' ? ship.error : null,
      updatedAt: ship.updatedAt, now,
    })
    return {
      // ty/quake/flight 的 error 统一先本地化：StateBlock 与顶栏不再出现英文/代码原文
      typhoon: statusCopy(resolveDataStatus({
        loading: ty.source === 'loading', refreshing: ty.refreshing, error: ty.error,
        count: ty.typhoons.length, updatedAt: ty.updatedAt, now, staleMs: STALE_MS.typhoon,
        stale: ty.stale, degraded: ty.degraded, demo: ty.source === 'sample', snapshot: ty.source === 'history',
      }), {
        module: 'typhoon', error: ty.error ? errorReason(ty.error) : null,
        updatedAt: ty.updatedAt, now, retryAfterS: ty.retryAfterS,
        noActive: ty.origin?.currentYearOk === true,
      }),
      quake: statusCopy(resolveDataStatus({
        loading: eq.loading, refreshing: eq.refreshing, error: eq.error,
        // 计数用未过滤的原始总数：筛选后为空不代表数据源为空
        count: eq.quakes.length, updatedAt: eq.updatedAt, now, staleMs: STALE_MS.quake,
        stale: eq.stale, degraded: eq.degraded,
      }), { module: 'quake', error: eq.error ? errorReason(eq.error) : null, updatedAt: eq.updatedAt, now }),
      flight: statusCopy(resolveDataStatus({
        // 从未成功拉取过（无数据 / 无时间戳 / 无错误）也按首次加载，不冒充「暂无数据」
        loading: fl.loading || (!fl.updatedAt && !fl.error && !fl.flights.length),
        refreshing: fl.refreshing, error: fl.error,
        count: fl.flights.length, updatedAt: fl.updatedAt, now, staleMs: STALE_MS.flight,
        stale: fl.stale, degraded: fl.degraded,
      }), { module: 'flight', error: fl.error ? errorReason(fl.error) : null, updatedAt: fl.updatedAt, now }),
      satellite: satStatus,
      ship: {
        ...shipSt,
        // 重连中（尚无错误）即使手里还有旧船，也不能在顶栏亮绿色脉冲点或说「更新于」冒充实时
        ...(shipConnecting && !ship.error && (shipSt.tone === 'live' || shipSt.code === 'loading')
          ? {
              tone: shipSt.tone === 'live' ? 'muted' : shipSt.tone,
              badgeTone: shipSt.tone === 'live' ? 'muted' : shipSt.badgeTone,
              headline: COPY.ship.loading,
            }
          : null),
        connecting: shipConnecting,
      },
    }
  }, [
    now,
    ty.source, ty.error, ty.typhoons.length, ty.updatedAt, ty.refreshing, ty.stale, ty.degraded, ty.retryAfterS,
    ty.origin?.currentYearOk,
    eq.loading, eq.error, eq.updatedAt, eq.refreshing, eq.stale, eq.degraded, eq.quakes,
    fl.loading, fl.error, fl.updatedAt, fl.refreshing, fl.stale, fl.degraded, fl.flights.length,
    satStatus,
    ship.mode, ship.error, ship.updatedAt, ship.refreshing, ship.stale, ship.degraded, ship.ships.length,
  ])

  const status = statuses[mode]
  // 窄屏顶栏的短状态：与面板徽标同源（不只是颜色点），完整文案由 title / aria-label 承担
  const compactStatus = compactStatusText(status, mode)
  // 航班来源行带 Worker 缓存/陈旧副本标记;台风来源行带主源/上一年度回退标记
  const flightSource = flightSourceText(fl.source, {
    cache: fl.cache, stale: fl.stale, staleAgeMs: fl.staleAgeMs,
  })
  const typhoonOrigin = typhoonOriginText(ty.origin)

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
      const b = map.getBounds()
      setMapView({
        zoom: map.getZoom(),
        width: map.getCanvas?.()?.clientWidth || null,
        bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
      })
      // MapLibre 自带英文 aria-label / title，改成中文并说明键盘用法
      const canvas = map.getCanvas?.()
      canvas?.setAttribute('aria-label', '交互式地图：方向键平移，加号与减号缩放；地图上的目标也可以在数据面板列表中选择')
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
      const mb = map.getBounds()
      setMapView({
        zoom: map.getZoom(),
        width: map.getCanvas?.()?.clientWidth || null,
        bounds: [mb.getWest(), mb.getSouth(), mb.getEast(), mb.getNorth()],
      })
      clearTimeout(moveTimer)
      moveTimer = setTimeout(() => {
        const c = map.getCenter()
        setFlightCenter([c.lng, c.lat])
        setShipBbox(shipViewport(map))
      }, 700)
    })
    // 只有带 originalEvent 的移动才是用户手势（flyTo / easeTo 触发的事件没有它）
    const markGestureStart = (e) => {
      if (e?.originalEvent) gestureRef.current = { active: true, at: Date.now() }
    }
    const markGestureEnd = () => { gestureRef.current = { active: false, at: Date.now() } }
    for (const type of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart']) map.on(type, markGestureStart)
    for (const type of ['dragend', 'zoomend', 'rotateend', 'pitchend']) map.on(type, markGestureEnd)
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

  // 导航是锚点链接,模式跟随地址栏片段:可直达、刷新保留、支持浏览器前进/后退。
  // hashchange 监听统一在上面 applyHash 里(模块 / 指南 / legacy 三态一次处理)。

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
    // 窗口缩放会改变地图宽度:同步给港口标签的“窄屏短名”判定(A-24)
    if (map) {
      const b = map.getBounds()
      setMapView({
        zoom: map.getZoom(),
        width: map.getCanvas?.()?.clientWidth || null,
        bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
      })
    }
    const ctrl = map?.getContainer?.()?.querySelector?.('.maplibregl-ctrl-bottom-right')
    applyControlOffset(ctrl, next)
    // 署名条实际高度驱动图例底边(A-26):375/390 下完整署名可能换成 2~3 行,
    // 固定 48px 会把法律署名盖住。测不到时退回 CSS 的 48px 兜底。
    const attrib = map?.getContainer?.()?.querySelector?.('.maplibregl-ctrl-attrib')
    const attribRect = attrib?.getBoundingClientRect?.()
    const root = appRef.current
    if (root?.style && attribRect && Number.isFinite(attribRect.height) && attribRect.height > 0) {
      root.style.setProperty('--gp-attrib-h', `${Math.ceil(attribRect.height)}px`)
    }
    map?.resize?.()
    return next
  }, [measureInsets])

  // ── 选中 → 居中：统一的镜头规则（纯函数 planMapFocus 决定目标与缩放） ──
  // 目标落在「可视地图区域」的中间：padding 来自实测的顶栏与面板占位，
  // 所以面板展开 / 移动端抽屉升起之后才测量，详情不会把目标盖住。
  const visibleBounds = (map, insets) => {
    try {
      const canvas = map.getCanvas?.()
      const w = canvas?.clientWidth || 0
      const h = canvas?.clientHeight || 0
      if (!w || !h) return null
      const nw = map.unproject([insets.left, insets.top])
      const se = map.unproject([w - insets.right, h - insets.bottom])
      return [nw.lng, se.lat, se.lng, nw.lat]
    } catch {
      return null
    }
  }

  const runMapFocus = useCallback((req) => {
    const map = mapRef.current
    if (!map || !req?.coord) return
    const insets = measureInsets() || computeViewportInsets({})
    const c = map.getCenter()
    const plan = planMapFocus({
      mode: req.mode,
      coord: req.coord,
      zoom: map.getZoom(),
      center: [c.lng, c.lat],
      bounds: visibleBounds(map, insets),
      minZoom: map.getMinZoom?.() ?? 1,
      maxZoom: map.getMaxZoom?.() ?? 22,
    })
    if (!plan) return
    map.flyTo({
      center: plan.center,
      zoom: plan.zoom,
      padding: { top: insets.top, bottom: insets.bottom, left: insets.left, right: insets.right },
      duration: flyDuration(plan.kind === 'pan' ? FOCUS_PAN_MS : FOCUS_FLY_MS, reduceMotionRef.current),
    })
  }, [measureInsets])

  const requestMapFocus = useCallback((req) => {
    if (!req?.coord) return
    pendingFocusRef.current = req
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current)
    const started = Date.now()
    const attempt = () => {
      const pending = pendingFocusRef.current
      if (!pending) return
      const g = gestureRef.current
      // 用户正在拖动 / 缩放：先让手势结束；最多等 3 秒，超时仍会居中（选中必须落到中心）
      if (g.active && Date.now() - g.at < 1500 && Date.now() - started < 3000) {
        focusTimerRef.current = setTimeout(attempt, 180)
        return
      }
      pendingFocusRef.current = null
      runMapFocus(pending)
    }
    // 等面板展开 / 详情渲染完成后再测量内边距并移动镜头（rAF 在提交之后执行）
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => attempt())
    else attempt()
  }, [runMapFocus])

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
    let mo = null
    const observed = new Set()
    const observeEl = (el) => {
      if (!ro || !el || observed.has(el)) return
      observed.add(el)
      ro.observe(el)
    }
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { syncMapViewport() })
      // 署名条/右下控件栈的实际高度变化(换行、字号档位)也驱动图例避让(A-26)
      observeEl(root.querySelector('.header'))
      observeEl(root.querySelector('.panel'))
      observeEl(root.querySelector('.maplibregl-ctrl-bottom-right'))
      // 懒加载面板 chunk 到达后才会出现真正的 .panel:观察 tabpanel 的直接子节点,
      // 面板一挂载就重新绑定 ResizeObserver 并重测,避免只观察到 Suspense 占位。
      const tabpanel = root.querySelector('#gp-tabpanel')
      if (tabpanel && typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(() => {
          observeEl(root.querySelector('.panel'))
          syncMapViewport()
        })
        mo.observe(tabpanel, { childList: true })
      }
    }
    return () => {
      window.removeEventListener('resize', onResize)
      mo?.disconnect()
      ro?.disconnect()
    }
  }, [mode, panelOpen, mapReady, syncMapViewport])

  // 台风路径适配视野(A-29):经度用连续化工具,179° → -179° 不会得到 358° 视野。
  // 独立成回调,供“模式切换/复位视野”和“台风数据到达”两处复用。
  const fitTyphoonBounds = useCallback((t) => {
    const map = mapRef.current
    if (!map || !t) return
    const pts = [...t.track.map((p) => p.coord), ...Object.values(t.forecasts).flat().map((p) => p.coord)]
    if (!pts.length) return
    const lats = pts.map((p) => p[1]).filter(Number.isFinite)
    const { min: minLon, max: maxLon } = continuousLonRange(pts)
    if (!lats.length || !Number.isFinite(minLon) || !Number.isFinite(maxLon)) return
    // padding 一律来自实测（顶栏真实高度 + 面板真实占位），不再写死 70 / 50% 视口
    const insets = insetsRef.current || measureInsets() || computeViewportInsets({})
    map.fitBounds(
      [[minLon, Math.min(...lats)], [maxLon, Math.max(...lats)]],
      {
        padding: { top: insets.top, bottom: insets.bottom, left: insets.left, right: insets.right },
        // 选中居中时 flyTo 已经把同一份 padding 写进了 transform；fitBounds 默认会把
        // 「选项 padding」与「transform 已有 padding」相加（移动端抽屉高度翻倍后直接
        // 超出画布 → cameraForBounds 返回 undefined → 复位视野/模式切换静默失效）。
        // absolutePadding 让它只按实测内边距计算。
        absolutePadding: true,
        duration: flyDuration(1200, reduceMotionRef.current),
        maxZoom: 6,
      }
    )
  }, [measureInsets])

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
      fitTyphoonBounds(typhoonRef.current)
    }
  }, [measureInsets, fitTyphoonBounds])

  // 模式切换 → 镜头（只依赖 mode:A-04）
  useEffect(() => {
    flyToMode(mode)
  }, [mode])

  // 台风数据到达 / 活动台风切换 → 适配视野。
  // 只在台风模块内、且台风 id 真正变化时执行:其他模块的地图操作不会被异步台风数据打断。
  // ref 在任何模块下都记录最新 id,保证“切回台风时由 mode effect 负责、这里不重复动画”。
  const prevTyphoonIdRef = useRef(null)
  useEffect(() => {
    const id = typhoon?.id ?? null
    const prev = prevTyphoonIdRef.current
    prevTyphoonIdRef.current = id
    if (mode !== 'typhoon' || !typhoon || id === prev) return
    fitTyphoonBounds(typhoon)
  }, [mode, typhoon?.id, fitTyphoonBounds])

  const onResetView = useCallback(() => { flyToMode(mode, { force: true }) }, [mode, flyToMode])

  // ── 选中：统一走"展开面板 + 详情可见 + 播报 + 居中" ──
  const onSelectQuake = useCallback((q) => {
    if (!q) return
    setSelectedQuake(q)
    ensurePanelOpen()
    bumpReveal()
    setAnnounce(`${describeSelection('quake', q)}，已居中`)
    requestMapFocus({ mode: 'quake', coord: q.coord })
  }, [ensurePanelOpen, bumpReveal, requestMapFocus])

  const onClearQuake = useCallback(() => {
    setSelectedQuake(null)
    setAnnounce('已取消选中地震')
  }, [])

  const onClickTrackPoint = useCallback((info) => {
    if (info?.index == null) return
    setPlaying(false)
    setTimeIdx(info.index)
    const t = typhoonRef.current
    const pt = info.object?.coord ? info.object : t?.track?.[info.index]
    if (!pt?.coord) return
    ensurePanelOpen()
    bumpReveal()
    setAnnounce(`已选中台风路径点${t?.name ? ` ${t.name} ` : ''}${fmtTime(pt.time)}，已居中`)
    requestMapFocus({ mode: 'typhoon', coord: pt.coord })
  }, [ensurePanelOpen, bumpReveal, requestMapFocus])

  // 机构预报点没有逐点详情卡：只居中 + 播报（提示框与预报线本身已给出该点信息）
  const onClickForecastPoint = useCallback((info) => {
    const p = info?.object
    if (!p?.coord) return
    ensurePanelOpen()
    const agency = AGENCY_NAMES[p.agency] || p.agency || ''
    setAnnounce(`已选中${agency ? ` ${agency} ` : ''}台风预报点，已居中`)
    requestMapFocus({ mode: 'typhoon', coord: p.coord })
  }, [ensurePanelOpen, requestMapFocus])

  const onSelectFlight = useCallback((f) => {
    if (!f) return
    setSelectedFlight(f.hex)
    setFlightInfo(null)
    setFlightInfoLoading(true)
    const seq = ++flightInfoSeqRef.current
    ensurePanelOpen()
    bumpReveal()
    setAnnounce(`${describeSelection('flight', f)}，已居中`)
    fl.loadServerTrail(f.hex)
    fl.loadFlightInfo(f.hex, f.callsign)
      .then((info) => { if (info && seq === flightInfoSeqRef.current) setFlightInfo(info) })
      .finally(() => { if (seq === flightInfoSeqRef.current) setFlightInfoLoading(false) })
    requestMapFocus({ mode: 'flight', coord: f.coord })
  }, [fl.loadServerTrail, fl.loadFlightInfo, ensurePanelOpen, bumpReveal, requestMapFocus])

  const onClearFlight = useCallback(() => {
    flightInfoSeqRef.current++
    setSelectedFlight(null)
    setFlightInfo(null)
    setFlightInfoLoading(false)
    setAnnounce('已取消选中航班')
  }, [])

  const onSelectSat = useCallback((s) => {
    if (!s) return
    setSelectedSat(s)
    ensurePanelOpen()
    bumpReveal()
    setSatFocusNonce((n) => n + 1)
    setAnnounce(`${describeSelection('satellite', s)}，已居中`)
  }, [ensurePanelOpen, bumpReveal])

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

  // A-16 统一对账:地震 / 航班 / 船舶 / 台风都按稳定 id 在最新集合里解析选中项,
  // 目标真正消失时清空并播报(不静默),数据刷新后不再保留旧对象引用。
  useEffect(() => {
    if (!selectedQuake) return
    // exists:false:列表即完整集合,目标不在列表里就是真的消失了(默认 true 只用于卫星星历探针)
    const r = reconcileSelection(selectedQuake, eq.quakes, { exists: false, idOf: (q) => q?.id })
    if (!r.changed) return
    setSelectedQuake(r.next)
    if (r.cleared) setAnnounce('已取消选中地震：更新后的数据中不再包含该记录')
  }, [eq.quakes, selectedQuake])

  useEffect(() => {
    if (!selectedShip) return
    const r = reconcileSelection(selectedShip, ship.ships, { exists: false, idOf: (s) => String(s?.mmsi ?? s?.id) })
    if (!r.changed) return
    setSelectedShip(r.next)
    if (r.cleared) setAnnounce('已取消选中船舶：更新后的数据中不再包含该船舶')
  }, [ship.ships, selectedShip])

  useEffect(() => {
    if (!selectedFlight) return
    const exists = fl.flights.some((f) => f.hex === selectedFlight)
    if (exists) return
    flightInfoSeqRef.current++
    setSelectedFlight(null)
    setFlightInfo(null)
    setFlightInfoLoading(false)
    setAnnounce('已取消选中航班：更新后的数据中不再包含该航班')
  }, [fl.flights, selectedFlight])

  useEffect(() => {
    if (!activeId) return
    if (ty.typhoons.some((t) => t.id === activeId)) return
    // 明确选中的台风消失:清空 activeId 并播报;若列表仍有其他台风,
    // 派生值按默认规则回退到首个可用台风,播报里说明这一回退而不是静默切换。
    setActiveId(null)
    setAnnounce(ty.typhoons.length
      ? '已取消选中台风：更新后的数据中不再包含该台风，已回退显示当前列表首个台风'
      : '已取消选中台风：更新后的数据中不再包含该台风')
  }, [ty.typhoons, activeId])

  const onSelectShip = useCallback((s) => {
    if (!s) return
    setSelectedShip(s)
    ensurePanelOpen()
    bumpReveal()
    setAnnounce(`${describeSelection('ship', s)}，已居中`)
    requestMapFocus({ mode: 'ship', coord: s.coord })
  }, [ensurePanelOpen, bumpReveal, requestMapFocus])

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
    const t = locateTarget
    if (!t?.coord) return
    requestMapFocus({ mode, coord: t.coord })
  }, [locateTarget, mode, requestMapFocus])

  // skip link:聚焦主内容,不改写 location.hash(A-15)
  const onSkipToMain = useCallback((e) => {
    e.preventDefault?.()
    if (typeof document === 'undefined') return
    document.getElementById('gp-main')?.focus?.()
  }, [])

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
        zoom: mapView?.zoom ?? null, bounds: mapView?.bounds ?? null,
        compact: mapView?.width != null ? mapView.width <= 560 : undefined,
        onClick: (info) => info.object && onSelectShip(info.object),
      })
    }
    return buildTyphoonLayers({
      typhoon, timeIdx: safeIdx, agencies,
      onClickPoint: onClickTrackPoint, onClickForecast: onClickForecastPoint,
    })
  }, [mode, quakes, quakeParams.colorBy, quakeParams.heatmap, typhoon, safeIdx, agencies, onSelectQuake, onClickTrackPoint, onClickForecastPoint, fl.flights, fl.trails, fl.trailsVersion, selectedFlight, flightInfo, flightCenter, onSelectFlight, ship.ships, selectedShip, shipColorBy, visibleTypes, visibleCountries, mapView, onSelectShip])

  // 脉冲动画源
  const pulseSource = useMemo(() => {
    if (mode === 'satellite') return null
    if (mode === 'quake') {
      // 热力图加载失败时地图已回退散点,扩散脉冲随之恢复,与图例口径一致(A-40)
      if (quakeParams.heatmap && heatmapState !== 'failed') return null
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
  }, [mode, quakes, quakeParams.heatmap, heatmapState, typhoon, safeIdx, now, fl.flights, selectedFlight, selectedShip])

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
      satcatError={sat.satcatError}
      satcatRetryAfterS={sat.satcatRetryAfterS}
      status={statuses.satellite}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
      revealKey={revealToken}
    />
  ) : mode === 'quake' ? (
    <QuakePanel
      quakes={quakes} total={eq.quakes.length} params={quakeParams} setParams={setQuakeParams}
      selected={selectedQuake} onSelect={onSelectQuake} onClear={onClearQuake}
      loading={eq.loading} error={eq.error} now={now} updatedAt={eq.updatedAt}
      status={statuses.quake}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
      revealKey={revealToken}
    />
  ) : mode === 'flight' ? (
    <FlightPanel
      flights={fl.flights} selected={selectedFlight} onSelect={onSelectFlight} onClear={onClearFlight}
      flightInfo={flightInfo} infoLoading={flightInfoLoading}
      loading={fl.loading} error={fl.error} updatedAt={fl.updatedAt} source={flightSource} now={now}
      status={statuses.flight}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
      revealKey={revealToken}
    />
  ) : isShip ? (
    <ShipPanel
      ships={ship.ships} selected={selectedShip} onSelect={onSelectShip} onClear={onClearShip}
      mode={ship.mode} error={ship.error} updatedAt={ship.updatedAt}
      colorBy={shipColorBy} setColorBy={setShipColorBy}
      visibleTypes={visibleTypes} setVisibleTypes={setVisibleTypes}
      visibleCountries={visibleCountries} setVisibleCountries={setVisibleCountries}
      simSpeed={shipSimSpeed} setSimSpeed={setShipSimSpeed}
      resetSim={ship.resetSim} simTimeRef={ship.simRef}
      status={statuses.ship}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
      revealKey={revealToken}
    />
  ) : (
    <TyphoonPanel
      typhoons={ty.typhoons} activeId={typhoon?.id} setActiveId={setActiveId} typhoon={typhoon}
      timeIdx={safeIdx} setTimeIdx={setTimeIdx}
      playing={playing} setPlaying={setPlaying} speed={speed} setSpeed={setSpeed}
      agencies={agencies} setAgencies={setAgencies}
      source={ty.source} origin={typhoonOrigin} noActive={ty.origin?.currentYearOk === true}
      error={ty.error} now={now} updatedAt={ty.updatedAt}
      retryAfterS={ty.retryAfterS}
      status={statuses.typhoon}
      open={panelOpen}
      onToggle={togglePanel}
      onRetry={onRefresh}
      revealKey={revealToken}
    />
  )

  return (
    <div ref={appRef} className="app" data-mode={mode} data-panel-open={panelOpen ? 'true' : 'false'}>
      <a className="gp-skip-link" href="#gp-main" onClick={onSkipToMain}>跳到主内容</a>

      <header className="header">
        <h1 className="brand">
          <span className="brand-logo" aria-hidden="true">{SITE.logo}</span>
          <span className="brand-text">
            <span className="brand-name">{SITE.name}</span>
            <span className="brand-sub">{SITE.tagline}</span>
            {/* 极窄屏隐藏品牌文字后，H1 仍要有可访问名称（其它宽度不参与读屏） */}
            <span className="gp-sr-only brand-mobile-name">{SITE.name}</span>
          </span>
        </h1>
        <nav className="tabs" role="tablist" aria-label="数据模块" aria-orientation="horizontal">
          {MODULES.map((m, i) => (
            <button
              key={m.id}
              ref={(el) => { tabRefs.current[i] = el }}
              type="button"
              role="tab"
              id={`gp-tab-${m.id}`}
              aria-label={m.label}
              aria-selected={mode === m.id}
              aria-controls="gp-tabpanel"
              tabIndex={mode === m.id ? 0 : -1}
              className={mode === m.id ? 'tab active gp-focusable' : 'tab gp-focusable'}
              onClick={() => selectModule(m.id)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
            ><span className="tab-icon" aria-hidden="true">{m.icon}</span> {m.label}</button>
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
          {/* 状态指示：脉冲点 + 一句话状态同属一个整体，语义色只在状态异常时出现 */}
          <span className="status">
            {/* 绿色脉冲点只在"实时"时出现，避免把旧数据/演示数据暗示成实时 */}
            {status.tone === 'live' && <span className="pulse-dot" aria-hidden="true" />}
            <span className={`updated${staleish ? ' is-stale' : ''}`} title={status.headline}>{status.headline}</span>
            {/* 窄屏不再只剩颜色点：可见短状态 + 完整文案（title / aria-label） */}
            <span className="status-compact" title={status.headline} aria-label={status.headline}>{compactStatus}</span>
          </span>
          <button
            type="button"
            className="refresh-btn gp-focusable"
            aria-label={`立即刷新${modeLabel}数据`}
            title={`立即刷新${modeLabel}数据`}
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
          <a
            className="help-entry"
            href={guideHref('data-sources')}
            aria-label="数据来源与免责声明"
            title="数据来源与免责声明"
          >
            <span className="entry-icon" aria-hidden="true">
              <svg className="gp-icon" viewBox="0 0 16 16">
                <path d="M2.5 3.5h11v9h-11z" />
                <path d="M5 6.2h6M5 8.5h6M5 10.8h3.5" />
              </svg>
            </span>
            <span className="entry-text">数据来源</span>
          </a>
          <button
            type="button"
            className="help-entry"
            onClick={() => openGuide(guideIdForModule(mode))}
            aria-label="打开当前模块的使用指南"
            title="打开当前模块的使用指南"
          >
            <span className="entry-icon" aria-hidden="true">
              <svg className="gp-icon" viewBox="0 0 16 16">
                <circle cx="8" cy="8" r="6.2" />
                <path d="M6.3 6.3a1.75 1.75 0 1 1 2.5 1.6c-.5.3-.8.7-.8 1.3" />
                <path d="M8 11.3v.1" />
              </svg>
            </span>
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
            focusNonce={satFocusNonce}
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
          {/* 非默认模块面板按需加载:chunk 到达前给出本地化加载态,不留空白 */}
          <Suspense fallback={(
            <div className="empty gp-empty" data-state="loading" role="status">
              <span className="gp-empty-art" aria-hidden="true" />
              {COPY.common.loading}
            </div>
          )}>
            {panel}
          </Suspense>
        </div>
        <Legend
          mode={mode}
          colorBy={quakeParams.colorBy}
          heatmap={quakeParams.heatmap}
          heatmapState={heatmapState}
          shipColorBy={shipColorBy}
        />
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
