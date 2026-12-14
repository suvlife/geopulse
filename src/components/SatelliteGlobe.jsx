import { useCallback, useEffect, useRef } from 'react'
import { Deck, FlyToInterpolator } from '@deck.gl/core'
import { getGlobeView, buildSatelliteLayers, resetSatelliteLayerCache } from '../layers/satelliteLayers.js'
import { createFrameGate } from '../layers/frameGate.js'
import { FOCUS_FLY_MS, planGlobeFocus } from '../layers/selectFocus.js'
import { flyDuration } from '../utils/interaction.js'
import { normalizeLongitude } from '../utils/geo.js'
import { usePrefersReducedMotion } from './ui/hooks.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

function getTooltip({ object }) {
  // 经度 0(本初子午线)是合法位置,不能用 truthy 判断
  if (!object || object.lon == null || object.alt < 0) return null
  const style = {
    background: 'rgba(12,16,30,0.92)', color: '#e8ecf6', fontSize: '12px',
    padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)',
    maxWidth: '260px',
  }
  const altKm = (object.alt / 1000).toFixed(0)
  return {
    html: `<b>${esc(object.name)}</b><br/>
      NORAD ${esc(object.norad)} · ${altKm} km<br/>
      <span style="opacity:0.7">点击查看详情与照片</span>`,
    style,
  }
}

// 读取地球当前视角（GlobeView 的 viewState 按 viewId 嵌套在 globe 下）
function readGlobeViewState(deck) {
  const vs = deck?.viewState || {}
  const cam = vs.globe || vs
  const num = (v, d) => (Number.isFinite(v) ? v : d)
  return {
    longitude: num(cam.longitude, 0),
    latitude: num(cam.latitude, 0),
    zoom: num(cam.zoom, 1.8),
    pitch: num(cam.pitch, 10),
    minZoom: num(cam.minZoom, 0.3),
    maxZoom: num(cam.maxZoom, 12),
  }
}

export default function SatelliteGlobe({
  positionsRef, frameRef, visibleGroupsRef,
  selected, orbitPath, showFootprint, onClick, focusNonce = null,
}) {
  const canvasRef = useRef(null)
  const deckRef = useRef(null)
  const gateRef = useRef(null)
  const onClickRef = useRef(onClick)
  const selectedRef = useRef(selected)
  const orbitPathRef = useRef(orbitPath)
  const footprintRef = useRef(showFootprint)
  // 用户正在拖动 / 缩放地球时不抢镜头：手势结束后再转过去
  const gestureRef = useRef({ active: false, at: 0 })
  const reduceMotion = usePrefersReducedMotion()
  const reduceMotionRef = useRef(reduceMotion)
  onClickRef.current = onClick
  selectedRef.current = selected
  orbitPathRef.current = orbitPath
  footprintRef.current = showFootprint
  reduceMotionRef.current = reduceMotion

  // 初始化 DeckGL。
  // onClick 走 ref:它若进入依赖数组,每次回调身份变化都会 finalize 整个 WebGL 上下文
  // 并重建 Deck(地图相机/瓦片缓存全丢),这里只在挂载时建一次。
  useEffect(() => {
    const gate = createFrameGate({ minInterval: 66 })
    gateRef.current = gate
    const deck = new Deck({
      canvas: canvasRef.current,
      views: getGlobeView(),
      initialViewState: {
        longitude: 116.4,
        latitude: 39.9,
        zoom: 1.8,
        minZoom: 0.3, // 允许拉远看 GEO 轨道
        maxZoom: 12,
        pitch: 10,
      },
      // 键盘控制由本组件的 keydown 统一处理(方向键旋转/平移、+/- 缩放、Home 重置)。
      // 关闭 deck 自带键盘控制器,避免同一按键被两个处理器同时消费(A-25)。
      controller: { keyboard: false },
      layers: [],
      getTooltip,
      // 卫星点最小只有 1.5px 且每秒在动，deck 默认 pickingRadius=0 时点击很容易点空
      //（实测刚挂载后的 4 次点击有 2 次 onClick 拿到空对象，等于"点了没反应"）。
      // 给 6px 的点选半径：点在目标附近就算点中。
      pickingRadius: 6,
      parameters: { clearColor: [4, 7, 16, 1] },
      useDevicePixels: Math.min(2, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1),
      onInteractionStateChange: (state) => {
        gestureRef.current = {
          active: !!(state?.isDragging || state?.isZooming),
          at: Date.now(),
        }
      },
      onClick: (info) => {
        if (info.object?.lon != null) onClickRef.current?.(info.object)
      },
    })
    deckRef.current = deck
    window.__deck = deck // 调试用

    // 渲染循环:直接读 positionsRef + frameRef,每帧直推 deck.gl,不经 React
    // 限到 ~15fps:1.6 万个点位每帧重建图层是移动端卡顿的主因
    let raf
    const render = (t) => {
      const vs = deck.viewState || {}
      const cam = vs.globe || vs // GlobeView 的 viewState 按 viewId 嵌套
      const frame = frameRef.current
      // 闸门内部同时判断帧号/相机(0.01° 精度)与 66ms 节流,零字符串分配
      if (gate.shouldRender(frame, cam.longitude, cam.latitude, t)) {
        const sats = positionsRef.current || []
        const layers = buildSatelliteLayers({
          satellites: sats,
          selected: selectedRef.current,
          orbitPath: orbitPathRef.current,
          visibleGroups: visibleGroupsRef.current,
          showFootprint: footprintRef.current,
          frame, // 作为 updateTrigger
          camera: { lon: cam.longitude ?? 0, lat: cam.latitude ?? 0 },
        })
        deck.setProps({ layers })
      }
      raf = requestAnimationFrame(render)
    }
    raf = requestAnimationFrame(render)

    return () => {
      cancelAnimationFrame(raf)
      gateRef.current = null
      // deck.finalize() 会 finalize 所有图层实例,缓存必须清空,
      // 否则下次进入卫星模式会拿到已 finalize 的实例(deck assert(!internalState))
      try {
        deck.finalize()
      } finally {
        resetSatelliteLayerCache()
      }
    }
  }, [positionsRef, frameRef, visibleGroupsRef])

  // ── 键盘 / 可访问控制(A-25)────────────────────────────────────────
  // 相机移动不重建 Deck:读当前 viewState → 改经/纬/缩放 → setProps。
  const moveCamera = useCallback(({ dLon = 0, dLat = 0, dZoom = 0, reset = false } = {}) => {
    const deck = deckRef.current
    if (!deck) return
    const vs = readGlobeViewState(deck)
    const minZoom = vs.minZoom
    const maxZoom = vs.maxZoom
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
    const longitude = reset ? 116.4 : normalizeLongitude(vs.longitude + dLon)
    const latitude = reset ? 39.9 : clamp(vs.latitude + dLat, -85, 85)
    const zoom = reset ? 1.8 : clamp(vs.zoom + dZoom, minZoom, maxZoom)
    deck.setProps({
      initialViewState: {
        ...vs,
        longitude,
        latitude,
        zoom,
        pitch: reset ? 10 : vs.pitch,
        transitionDuration: 0,
      },
    })
  }, [])

  const onCanvasKeyDown = (e) => {
    const step = e.shiftKey ? 12 : 4
    let next = null
    switch (e.key) {
      case 'ArrowLeft': next = { dLon: -step }; break
      case 'ArrowRight': next = { dLon: step }; break
      case 'ArrowUp': next = { dLat: step }; break
      case 'ArrowDown': next = { dLat: -step }; break
      case '+': case '=': case 'PageUp': next = { dZoom: 0.5 }; break
      case '-': case '_': case 'PageDown': next = { dZoom: -0.5 }; break
      case 'Home': case '0': next = { reset: true }; break
      default: return
    }
    e.preventDefault()
    moveCamera(next)
  }

  // 分组开关/选中/轨道/覆盖圈变化 → 强制重绘。
  // 不用依赖数组读 visibleGroupsRef.current(可变值放进 deps 不可靠),
  // 改成每次渲染后比对签名,行为与原来一致且更稳。
  const redrawSigRef = useRef(null)
  useEffect(() => {
    const sig = [selected?.id ?? null, orbitPath, showFootprint, visibleGroupsRef.current]
    const prev = redrawSigRef.current
    if (
      !prev ||
      prev[0] !== sig[0] ||
      prev[1] !== sig[1] ||
      prev[2] !== sig[2] ||
      prev[3] !== sig[3]
    ) {
      redrawSigRef.current = sig
      gateRef.current?.invalidate()
    }
  })

  // 选中卫星 → 把地球转到以它为中心:按轨道高度选缩放,让整个轨道椭圆可见
  // (近视角下轨道大圆看起来像切线,必须拉远到全地球视角)。
  // 只在「选中动作」时触发(选中 id 或 focusNonce 变化),卫星自己移动不会带着镜头跑;
  // 视角经 deck.gl FlyToInterpolator 平滑过渡,减少动态效果时直接跳到位。
  // 依赖数组里只有 id / nonce:回调与选中对象都走 ref,不会让 Deck 重建(那会 finalize WebGL 上下文)。
  useEffect(() => {
    const deck = deckRef.current
    const sat = selectedRef.current
    if (!deck || !sat) return
    const started = Date.now()
    let timer = null
    let cancelled = false
    const fly = () => {
      if (cancelled) return
      const g = gestureRef.current
      // 手势进行中先让用户操作;最多等 3 秒,超时仍会转过去(选中必须落到中心)
      if (g.active && Date.now() - g.at < 1500 && Date.now() - started < 3000) {
        timer = setTimeout(fly, 200)
        return
      }
      const plan = planGlobeFocus({ lon: sat.lon, lat: sat.lat, alt: sat.alt })
      if (!plan) return
      deck.setProps({
        initialViewState: {
          ...readGlobeViewState(deck),
          longitude: plan.longitude,
          latitude: plan.latitude,
          zoom: plan.zoom,
          transitionDuration: flyDuration(FOCUS_FLY_MS, reduceMotionRef.current),
          transitionInterpolator: new FlyToInterpolator({ speed: 1.2, curve: 1.4 }),
          // deck 只在 initialViewState 与上一次不同(deepEqual)时才覆盖内部视角;
          // 用户拖走后再点同一颗星时目标值可能完全相同,带一个只增不减的令牌强制重新应用。
          // GlobeViewport / Controller 会忽略这个未知键。
          focusToken: started,
        },
      })
    }
    fly()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [selected?.id, focusNonce])

  return (
    <>
      <canvas
        ref={canvasRef}
        role="img"
        tabIndex={0}
        aria-label="交互式 3D 地球：可拖拽旋转、滚轮缩放，点击卫星查看档案；聚焦画布后可用方向键旋转、加号与减号或 PageUp/PageDown 缩放、Home 或 0 重置视角"
        aria-describedby="gp-globe-kbd-help"
        onKeyDown={onCanvasKeyDown}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
      />
      {/* 可见的键盘帮助与等价缩放/重置控件:隐藏 MapControls 时仍可键盘触达 */}
      <p className="globe-kbd-help" id="gp-globe-kbd-help">键盘：方向键旋转 · +/- 缩放 · Home 重置</p>
      <div className="globe-controls" role="group" aria-label="3D 地球控制">
        <button type="button" className="globe-ctrl gp-focusable" aria-label="放大 3D 地球" title="放大" onClick={() => moveCamera({ dZoom: 0.5 })}>+</button>
        <button type="button" className="globe-ctrl gp-focusable" aria-label="缩小 3D 地球" title="缩小" onClick={() => moveCamera({ dZoom: -0.5 })}>−</button>
        <button type="button" className="globe-ctrl gp-focusable" aria-label="重置 3D 地球视角" title="重置视角" onClick={() => moveCamera({ reset: true })}>⟲</button>
      </div>
    </>
  )
}
