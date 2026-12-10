import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import SatelliteGlobe from './components/SatelliteGlobe.jsx'
import SatellitePanel from './components/SatellitePanel.jsx'
import Legend from './components/Legend.jsx'
import HelpPanel from './content/HelpPanel.jsx'
import { SITE, MODULES, guideForModule, guideHref, moduleHref, parseHash } from './content/index.js'
import { COPY } from './copy.js'
import { fmtTime } from './utils/geo.js'
import { TY_CATS } from './utils/scales.js'
import { BASEMAPS, getBasemap, loadBasemapPref, saveBasemapPref, pickFastestBasemap } from './utils/basemaps.js'

// deck.gl tooltip 支持 html 字符串,第三方字段必须先转义,防注入
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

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
  const mapEl = useRef(null)
  const mapRef = useRef(null)
  const overlayRef = useRef(null)

  const [mode, setMode] = useState(SITE.defaultModule)
  const [now, setNow] = useState(Date.now())
  const isSatellite = mode === 'satellite'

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

  // 模式切换 → 镜头
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (mode === 'satellite') {
      // 卫星模式用独立 3D 地球,MapLibre 常驻后台(不卸载,避免白屏)
      overlayRef.current?.setProps({ layers: [] })
      return
    }
    // 从卫星模式返回时容器尺寸可能变化,恢复渲染
    requestAnimationFrame(() => map.resize())
    if (mode === 'quake') {
      map.flyTo({ center: [150, 8], zoom: 1.6, duration: 1200 })
    } else if (mode === 'ship') {
      // 马六甲海峡视角
      map.flyTo({ center: [101.0, 2.0], zoom: 6, duration: 1200 })
    } else if (mode === 'flight') {
      if (firstFlightVisitRef.current) {
        // 首次进入航班页:无论此前地图在哪,都以北京为起始视角
        firstFlightVisitRef.current = false
        setFlightCenter(BEIJING)
        map.flyTo({ center: BEIJING, zoom: 5.5, duration: 1200 })
      } else if (map.getZoom() < 4) {
        map.flyTo({ center: flightCenter, zoom: 5, duration: 1000 })
      }
    } else if (typhoon) {
      const pts = [...typhoon.track.map((p) => p.coord), ...Object.values(typhoon.forecasts).flat().map((p) => p.coord)]
      const lons = pts.map((p) => p[0]), lats = pts.map((p) => p[1])
      // 手机:面板贴底占 46vh → 用下方 padding;桌面:面板悬浮在左 → 用左侧 padding
      const mobile = window.innerWidth <= 860
      map.fitBounds(
        [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        {
          padding: mobile
            ? { left: 30, right: 30, top: 70, bottom: Math.round(window.innerHeight * 0.5) }
            : { left: 400, right: 60, top: 80, bottom: 60 },
          duration: 1200,
          maxZoom: 6,
        }
      )
    }
  }, [mode, typhoon?.id])

  const onSelectQuake = useCallback((q) => {
    setSelectedQuake(q)
    mapRef.current?.flyTo({ center: q.coord, zoom: 5.5, duration: 900 })
  }, [])

  const onClickTrackPoint = useCallback((info) => {
    if (info?.index != null) { setPlaying(false); setTimeIdx(info.index) }
  }, [])

  const onSelectFlight = useCallback((f) => {
    setSelectedFlight(f.hex)
    setFlightInfo(null)
    fl.loadServerTrail(f.hex)
    fl.loadFlightInfo(f.hex, f.callsign).then((info) => { if (info) setFlightInfo(info) })
    const map = mapRef.current
    if (map && map.getZoom() < 6) map.flyTo({ center: f.coord, zoom: 6.5, duration: 800 })
  }, [fl.loadServerTrail, fl.loadFlightInfo])

  const onSelectSat = useCallback((s) => {
    setSelectedSat(s)
    if (s) setOrbitPath(sat.getOrbitPath(s))
    else setOrbitPath([])
  }, [sat.getOrbitPath])

  const onSelectShip = useCallback((s) => {
    setSelectedShip(s)
    const map = mapRef.current
    if (map && map.getZoom() < 7) map.flyTo({ center: s.coord, zoom: 8, duration: 800 })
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
    // 无脉冲动画的模式(如船舶)只需静态图层,不需要动画循环
    if (!pulseSource || pulseSource.type === 'ship') return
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
  }, [layers, pulseSource])

  const updatedAt = mode === 'quake' ? eq.updatedAt : mode === 'flight' ? fl.updatedAt : mode === 'satellite' ? sat.updatedAt : mode === 'ship' ? ship.updatedAt : ty.updatedAt
  const refresh = mode === 'quake' ? eq.refresh : mode === 'flight' ? fl.refresh : mode === 'satellite' ? sat.refresh : mode === 'ship' ? ship.refresh : ty.refresh

  const isShip = mode === 'ship'
  // 顶栏状态:有数据时间就显示时间(卫星是星历时间),否则显示当前状态
  const timeLabel = mode === 'satellite' ? COPY.satellite.timeLabel : COPY.common.updatedAt
  const statusText = updatedAt
    ? `${timeLabel} ${fmtTime(updatedAt)}`
    : isShip
      ? (ship.mode === 'demo' ? COPY.ship.badge.demo : COPY.ship.badge.connecting)
      : COPY.common.loading

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="brand-logo">{SITE.logo}</span>
          <span className="brand-name">{SITE.name}</span>
          <span className="brand-sub">{SITE.tagline}</span>
        </div>
        <nav className="tabs">
          {MODULES.map((m) => (
            <button key={m.id} className={mode === m.id ? 'tab active' : 'tab'} onClick={() => selectModule(m.id)}>{m.icon} {m.label}</button>
          ))}
        </nav>
        <div className="header-right">
          {!isSatellite && (
            <select
              className="basemap-select"
              value={basemapId}
              onChange={(e) => { setBasemapId(e.target.value); saveBasemapPref(e.target.value) }}
              title="切换底图"
            >
              {BASEMAPS.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          <span className="pulse-dot" />
          <span className="updated">{statusText}</span>
          <button className="refresh-btn" onClick={refresh} title={COPY.common.refresh}>⟳</button>
        </div>
      </header>

      <div className="map-wrap">
        {/* 地图常驻:卫星模式只隐藏,不卸载(卸载会让 MapLibre canvas 脱离 DOM,返回后白屏) */}
        <div ref={mapEl} className="map" style={{ visibility: isSatellite ? 'hidden' : 'visible' }} />
        {/* 内容入口浮在地图右上角:不占顶栏宽度,窄屏顶栏不会溢出 */}
        <div className="help-entries">
          <a className="help-entry" href={guideHref('data-sources')} aria-label="数据来源与免责声明">
            <span className="entry-icon" aria-hidden="true">📚</span>
            <span className="entry-text">数据来源</span>
          </a>
          <button
            className="help-entry"
            onClick={() => openGuide(guideForModule(mode)?.id || 'overview')}
            aria-label="打开当前模块的使用指南"
            title="打开当前模块的使用指南"
          >
            <span className="entry-icon" aria-hidden="true">❓</span>
            <span className="entry-text">使用指南</span>
          </button>
        </div>
        {!mapReady && !isSatellite && <div className="map-loading"><span className="spinner" />{COPY.common.basemapLoading}</div>}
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
        {isSatellite ? (
          <SatellitePanel
            satellites={sat.satellites}
            satinfo={sat.satinfo}
            selected={selectedSat}
            onSelect={onSelectSat}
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
          />
        ) : mode === 'quake' ? (
          <QuakePanel
            quakes={quakes} total={eq.quakes.length} params={quakeParams} setParams={setQuakeParams}
            selected={selectedQuake} onSelect={onSelectQuake}
            loading={eq.loading} error={eq.error} now={now}
          />
        ) : mode === 'flight' ? (
          <FlightPanel
            flights={fl.flights} selected={selectedFlight} onSelect={onSelectFlight} flightInfo={flightInfo}
            loading={fl.loading} error={fl.error} updatedAt={fl.updatedAt} source={fl.source} now={now}
          />
        ) : isShip ? (
          <ShipPanel
            ships={ship.ships} selected={selectedShip} onSelect={onSelectShip}
            mode={ship.mode} error={ship.error} source={ship.source}
            colorBy={shipColorBy} setColorBy={setShipColorBy}
            visibleTypes={visibleTypes} setVisibleTypes={setVisibleTypes}
            visibleCountries={visibleCountries} setVisibleCountries={setVisibleCountries}
            simSpeed={shipSimSpeed} setSimSpeed={setShipSimSpeed}
            resetSim={ship.resetSim} simTimeRef={ship.simRef}
          />
        ) : (
          <TyphoonPanel
            typhoons={ty.typhoons} activeId={typhoon?.id} setActiveId={setActiveId} typhoon={typhoon}
            timeIdx={safeIdx} setTimeIdx={setTimeIdx}
            playing={playing} setPlaying={setPlaying} speed={speed} setSpeed={setSpeed}
            agencies={agencies} setAgencies={setAgencies}
            source={ty.source} error={ty.error} now={now}
          />
        )}
        <Legend mode={mode} colorBy={quakeParams.colorBy} />
      </div>
      {helpGuide && <HelpPanel guideId={helpGuide} onClose={closeGuide} />}
    </div>
  )
}
